import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { normalizeWin32ComparisonPath } from "../src/canonical-path.ts";
import { addApprovedRoot, defaultConfig, getConfigDir, loadConfig, removeApprovedRoot, saveConfig } from "../src/config.ts";
import { AuditLogger, buildSanitizedChildEnv, canonicalizePath, checkCommandSafety, getSensitiveDeniedPaths, isPathInside, protectedPathCheck, resolveSafePath, SecurityError, splitAbsolutePath } from "../src/security.ts";

let workspaceDir: string;
let outsideDir: string;
let configDir: string;

function supportsCaseCollisions(parent: string): boolean {
  const probe = mkdtempSync(join(parent, "gemination-case-probe-"));
  try {
    writeFileSync(join(probe, "a"), "");
    writeFileSync(join(probe, "A"), "");
    return readdirSync(probe).length === 2;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function ignoresCase(parent: string): boolean {
  return !supportsCaseCollisions(parent);
}

// Windows without Developer Mode (or an elevated shell) cannot create
// symlinks: symlinkSync throws EPERM before the assertion under test runs.
// Probe once so those two tests skip on such a host; junctions (which need no
// privilege) are unaffected elsewhere in this file. CI runners can create
// symlinks, so CI always runs both tests.
const symlinkCapable = process.env.CI === "true" || canCreateSymlink(tmpdir());
function canCreateSymlink(parent: string): boolean {
  const probe = mkdtempSync(join(parent, "gemination-symlink-probe-"));
  try {
    symlinkSync(join(probe, "target"), join(probe, "link"));
    return true;
  } catch (error) {
    // Only a refused privilege means the host cannot create symlinks.
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

beforeEach(() => {
  workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "gemination-sec-ws-")));
  outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "gemination-sec-out-")));
  configDir = mkdtempSync(join(tmpdir(), "gemination-sec-cfg-"));
  mkdirSync(join(workspaceDir, "sub"), { recursive: true });
  writeFileSync(join(workspaceDir, "sub", "hello.txt"), "hello\n");
  writeFileSync(join(outsideDir, "secret.txt"), "nope\n");
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test("keeps model gateway credentials and account settings out of workspace processes", () => {
  const settings = {
    GEMINATION_PROVIDER_API_KEY: "gateway-test-key",
    GEMINATION_PROVIDER_ADMIN_TOKEN: "gateway-test-admin",
    GEMINATION_ASIDE_PROFILE: "fixture-profile",
    GEMINATION_BROWSER: "edge",
    GEMINATION_CHROME_BIN: join(outsideDir, "browser"),
    GEMINATION_BROWSER_PROFILE_DIR: join(workspaceDir, "private-browser"),
    GEMINATION_BROWSER_HEADLESS: "1",
    GEMINATION_GOOGLE_ACCOUNT: "fixture@example.test",
    GEMINATION_ASIDE_MODE_ID: "1111111111111111",
    GEMINATION_ABKIT_BIN: join(outsideDir, "ABHost"),
    GEMINATION_ABKIT_DATA_DIR: join(workspaceDir, "private-abkit"),
    GEMINATION_ABKIT_PROFILE: "fixture",
  } as const;
  const entries = Object.entries(settings);
  const previous = entries.map(([name]) => process.env[name]);
  try {
    for (const [name, value] of entries) process.env[name] = value;
    const child = buildSanitizedChildEnv();
    for (const [name, value] of entries) {
      expect(child[name]).toBeUndefined();
      expect(process.env[name]).toBe(value);
    }
    expect(() => resolveSafePath(settings.GEMINATION_BROWSER_PROFILE_DIR, [workspaceDir], workspaceDir, { configDir, allowMissingLeaf: true })).toThrow();
    expect(() => resolveSafePath(join(settings.GEMINATION_ABKIT_DATA_DIR, "fixture", "cookies.db"), [workspaceDir], workspaceDir, { configDir, allowMissingLeaf: true })).toThrow();
    // Windows names the variable Path; look it up the way the platform does.
    const path = (env: Record<string, string | undefined>) =>
      env[Object.keys(env).find(name => name.toUpperCase() === "PATH")!];
    expect(path(child)).toBe(path(process.env));
  } finally {
    for (const [index, [name]] of entries.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

describe("resolveSafePath", () => {
  test.if(process.platform === "darwin" || process.platform === "win32")("protects ego lite's daily profile even inside an approved workspace", () => {
    const platform = process.platform;
    const daily = platform === "win32" ? join(workspaceDir, "Citro Labs", "ego lite", "User Data") : join(workspaceDir, "Library", "Application Support", "Citro Labs", "ego lite");
    // Bun caches os.homedir() at startup; launch with a disposable home rather than touching a real profile.
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
      import { resolveSafePath } from './src/security.ts';
      const [root, configDir, daily] = process.argv.slice(1);
      const check = path => resolveSafePath(path, [root], root, { configDir, allowMissingLeaf: true });
      console.log(check('sub/hello.txt'));
      console.log(check(daily));`, workspaceDir, configDir, join(daily, "Default", "example")], {
      cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: workspaceDir, USERPROFILE: workspaceDir, LOCALAPPDATA: workspaceDir },
      stdout: "pipe", stderr: "pipe",
    });
    expect(child.stdout.toString().trim()).toBe(join(workspaceDir, "sub", "hello.txt"));
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("protected path");
  });

  test("allows files inside workspace root", () => {
    const resolved = resolveSafePath("sub/hello.txt", [workspaceDir], workspaceDir, { configDir });
    expect(resolved.endsWith(join("sub", "hello.txt"))).toBe(true);
  });

  test("allows missing nested leaf when allowMissingLeaf is true", () => {
    const resolved = resolveSafePath("newdir/nested/file.ts", [workspaceDir], workspaceDir, {
      allowMissingLeaf: true,
      configDir,
    });
    expect(resolved.endsWith(join("newdir", "nested", "file.ts"))).toBe(true);
  });

  test("blocks .. traversal outside root", () => {
    expect(() =>
      resolveSafePath(`../${basename(outsideDir)}/secret.txt`, [workspaceDir], workspaceDir, {
        configDir,
      }),
    ).toThrow(SecurityError);
  });

  test("blocks sibling directory sharing prefix without separator boundary", () => {
    const siblingPrefix = `${workspaceDir}-sibling`;
    mkdirSync(siblingPrefix, { recursive: true });
    writeFileSync(join(siblingPrefix, "trap.txt"), "trap\n");
    try {
      expect(() =>
        resolveSafePath(join(siblingPrefix, "trap.txt"), [workspaceDir], workspaceDir, { configDir }),
      ).toThrow(SecurityError);
    } finally {
      rmSync(siblingPrefix, { recursive: true, force: true });
    }
  });

  test.skipIf(!symlinkCapable)("blocks symlink pointing outside workspace root", () => {
    const linkPath = join(workspaceDir, "escape-link");
    symlinkSync(outsideDir, linkPath);
    expect(() =>
      resolveSafePath(join(linkPath, "secret.txt"), [workspaceDir], workspaceDir, { configDir }),
    ).toThrow(SecurityError);
  });

  test.skipIf(!symlinkCapable)("blocks dangling symlink pointing outside workspace root even with allowMissingLeaf", () => {
    const danglingTarget = join(outsideDir, "does-not-exist-yet", "secret.txt");
    const danglingLink = join(workspaceDir, "dangling-out");
    symlinkSync(danglingTarget, danglingLink);
    expect(() =>
      resolveSafePath("dangling-out", [workspaceDir], workspaceDir, {
        allowMissingLeaf: true,
        configDir,
      }),
    ).toThrow(SecurityError);

    const danglingDirLink = join(workspaceDir, "dangling-dir");
    symlinkSync(join(outsideDir, "nonexistent-dir"), danglingDirLink, "dir");
    expect(() =>
      resolveSafePath("dangling-dir/nested/pwn.txt", [workspaceDir], workspaceDir, {
        allowMissingLeaf: true,
        configDir,
      }),
    ).toThrow(SecurityError);
  });

  test("blocks sensitive directories even if root is home", () => {
    const home = homedir();
    const sshDir = join(home, ".ssh");
    expect(() =>
      resolveSafePath(sshDir, [home], home, { allowMissingLeaf: true, configDir }),
    ).toThrow(SecurityError);
    expect(() =>
      resolveSafePath(join(configDir, "state.json"), [configDir], configDir, {
        allowMissingLeaf: true,
        configDir,
      }),
    ).toThrow(SecurityError);
  });

  test("a named profile cannot read shared receipts or another profile's files through an approved parent", () => {
    const accounts = join(workspaceDir, "accounts");
    const named = join(accounts, "profiles", "current");
    const protectedFiles = [
      join(accounts, "file-receipts.jsonl"),
      join(accounts, "file-receipts.jsonl.lock"),
      join(accounts, "profiles", "other", "file-receipts.jsonl"),
    ];
    mkdirSync(named, { recursive: true });
    mkdirSync(join(accounts, "profiles", "other"), { recursive: true });
    for (const path of protectedFiles) {
      writeFileSync(path, "private\n");
      expect(() => resolveSafePath(path, [workspaceDir], workspaceDir, {
        configDir: named,
      })).toThrow(SecurityError);
    }
  });

  test("blocks /tmp/test.png when /tmp is not an approved workspace root", () => {
    expect(() =>
      resolveSafePath("/tmp/test.png", [workspaceDir], workspaceDir, {
        allowMissingLeaf: true,
        configDir,
      }),
    ).toThrow(SecurityError);
  });

  test("allows mounted non-system /Volumes entries and blocks unmounted or ghost volumes", () => {
    const fakeVolumesRoot = realpathSync(mkdtempSync(join(tmpdir(), "gemination-fake-volumes-")));
    try {
      const mountedVol = join(fakeVolumesRoot, "Backup");
      const ghostVol = join(fakeVolumesRoot, "GhostDisk");
      mkdirSync(join(mountedVol, "projects"), { recursive: true });
      mkdirSync(ghostVol, { recursive: true });
      writeFileSync(join(mountedVol, "projects", "notes.txt"), "ok\n");

      const mountedSet = new Set([mountedVol]);
      const volumesPolicy = {
        platform: "darwin",
        volumesRoot: fakeVolumesRoot,
        isMountedVolume: (volPath: string) => mountedSet.has(volPath),
      };

      expect(
        resolveSafePath(join(mountedVol, "projects", "notes.txt"), [fakeVolumesRoot], fakeVolumesRoot, {
          configDir,
          volumesPolicy,
        }),
      ).toBe(join(mountedVol, "projects", "notes.txt"));
      expect(
        resolveSafePath(join(mountedVol, "projects", "new-file.txt"), [fakeVolumesRoot], fakeVolumesRoot, {
          allowMissingLeaf: true,
          configDir,
          volumesPolicy,
        }),
      ).toBe(join(mountedVol, "projects", "new-file.txt"));

      expect(() =>
        resolveSafePath(join(fakeVolumesRoot, "UnmountedDisk", "newfile.txt"), [fakeVolumesRoot], fakeVolumesRoot, {
          allowMissingLeaf: true,
          configDir,
          volumesPolicy,
        }),
      ).toThrow(SecurityError);
      expect(() =>
        resolveSafePath(join(ghostVol, "newfile.txt"), [fakeVolumesRoot], fakeVolumesRoot, {
          allowMissingLeaf: true,
          configDir,
          volumesPolicy,
        }),
      ).toThrow(SecurityError);
    } finally {
      rmSync(fakeVolumesRoot, { recursive: true, force: true });
    }
  });

  test("blocks /Volumes system volumes and sensitive backup/secret subtrees even when mounted", () => {
    const fakeVolumesRoot = realpathSync(mkdtempSync(join(tmpdir(), "gemination-fake-volumes-sec-")));
    try {
      const mountedVol = join(fakeVolumesRoot, "Backup");
      const macHdVol = join(fakeVolumesRoot, "Macintosh HD");
      const recoveryVol = join(fakeVolumesRoot, "Recovery");
      const prebootVol = join(fakeVolumesRoot, "Preboot");
      const vmVol = join(fakeVolumesRoot, "VM");
      for (const dir of [mountedVol, macHdVol, recoveryVol, prebootVol, vmVol]) {
        mkdirSync(dir, { recursive: true });
      }

      const mountedSet = new Set([mountedVol, macHdVol, recoveryVol, prebootVol, vmVol]);
      const volumesPolicy = {
        platform: "darwin",
        volumesRoot: fakeVolumesRoot,
        isMountedVolume: (volPath: string) => mountedSet.has(volPath),
      };

      for (const deniedPath of [
        join(macHdVol, "etc", "passwd"),
        join(recoveryVol, "foo"),
        join(prebootVol, "foo"),
        join(vmVol, "swapfile0"),
        join(mountedVol, "Users", "indo", ".ssh", "id_rsa"),
        join(mountedVol, "Users", "indo", ".aws", "credentials"),
        join(mountedVol, "Users", "indo", ".config", "gemination", "config.json"),
        join(mountedVol, "Users", "indo", "Library", "Keychains", "login.keychain-db"),
        join(mountedVol, ".timemachine", "foo"),
        join(mountedVol, ".backupdb", "foo"),
        join(mountedVol, "Backups.backupdb", "foo"),
      ]) {
        expect(() =>
          resolveSafePath(deniedPath, [fakeVolumesRoot], fakeVolumesRoot, {
            allowMissingLeaf: true,
            configDir,
            volumesPolicy,
          }),
        ).toThrow(SecurityError);
      }
    } finally {
      rmSync(fakeVolumesRoot, { recursive: true, force: true });
    }
  });

  test.if(process.platform === "darwin")("enforces real /Volumes policy on darwin", () => {
    for (const blockedPath of [
      "/Volumes/Macintosh HD/etc/passwd",
      "/Volumes/Recovery/foo",
      "/Volumes/Preboot/foo",
      "/Volumes/VM/foo",
      "/Volumes/UnmountedDisk/newfile.txt",
      "/Volumes/Backup/Users/indo/.ssh/id_rsa",
      "/Volumes/Backup/Users/indo/.aws/credentials",
      "/Volumes/Backup/Users/indo/.config/gemination/config.json",
      "/Volumes/Backup/Users/indo/Library/Keychains/login.keychain-db",
      "/Volumes/Backup/.timemachine/foo",
      "/Volumes/Backup/.backupdb/foo",
      "/tmp/test.png",
    ]) {
      expect(() =>
        resolveSafePath(blockedPath, ["/Volumes"], "/Volumes", {
          allowMissingLeaf: true,
          configDir,
        }),
      ).toThrow(SecurityError);
    }

    const isProtected = protectedPathCheck(configDir);
    expect(isProtected("/Volumes/Macintosh HD/etc/passwd")).toBe(true);
    expect(isProtected("/Volumes/Recovery/foo")).toBe(true);
    expect(isProtected("/Volumes/Backup/.timemachine/foo")).toBe(true);
    expect(isProtected("/Volumes/Backup/Users/indo/.ssh/id_rsa")).toBe(true);
    expect(isProtected("/Volumes/Backup/projects/readme.md")).toBe(false);
  });
});

describe("canonicalizePath", () => {
  test("agrees with realpath for a symlinked mid-path component", () => {
    const linkPath = join(workspaceDir, "alias");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(join(workspaceDir, "sub"), linkPath, linkType);
    const expected = join(realpathSync(workspaceDir), "sub", "hello.txt");
    expect(canonicalizePath(join(linkPath, "hello.txt"))).toBe(expected);
  });

  test("throws by default on missing paths and canonicalizes existing prefix when allowMissing is true", () => {
    const linkPath = join(workspaceDir, "alias");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(join(workspaceDir, "sub"), linkPath, linkType);
    const missingViaLink = join(linkPath, "no-such-dir", "file.txt");
    expect(() => canonicalizePath(missingViaLink)).toThrow();
    expect(canonicalizePath(missingViaLink, { allowMissing: true })).toBe(
      join(realpathSync(workspaceDir), "sub", "no-such-dir", "file.txt"),
    );

    if (process.platform === "darwin" && ignoresCase(tmpdir())) {
      const missingCaseVariant = join(workspaceDir, "SUB", "no-such-dir", "file.txt");
      expect(canonicalizePath(missingCaseVariant, { allowMissing: true })).toBe(
        join(realpathSync(workspaceDir), "sub", "no-such-dir", "file.txt"),
      );
    }
  });

  test("throws SecurityError on symlink cycles even when allowMissing is true", () => {
    if (process.platform === "win32") return;
    const loopA = join(workspaceDir, "loop-a");
    const loopB = join(workspaceDir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(() => canonicalizePath(loopA)).toThrow(SecurityError);
    expect(() => canonicalizePath(join(loopA, "missing"), { allowMissing: true })).toThrow(SecurityError);
  });

  test("keeps a Windows drive root intact instead of probing a drive-relative path", () => {
    const winPath = ["C:", "Users", "indo", "Documents"].join(win32.sep);
    const { root, segments } = splitAbsolutePath(winPath, win32);
    expect(root).toBe(`C:${win32.sep}`);
    expect(segments).toEqual(["Users", "indo", "Documents"]);
    expect(win32.join(root, segments[0] ?? "")).toBe(["C:", "Users"].join(win32.sep));
  });

  test("reports the on-disk casing so a case-variant of an existing path still resolves", () => {
    if (process.platform !== "darwin" || !ignoresCase(tmpdir())) return;
    const actual = join(workspaceDir, "sub", "hello.txt");
    const variant = join(workspaceDir, "SUB", "hello.txt");
    expect(canonicalizePath(variant)).toBe(canonicalizePath(actual));
    expect(() =>
      resolveSafePath(variant, [workspaceDir], workspaceDir, { configDir }),
    ).not.toThrow();
  });

  test("prefers the exact directory entry over a case-folded match", () => {
    if (process.platform !== "darwin" || !supportsCaseCollisions(tmpdir())) return;
    const root = mkdtempSync(join(tmpdir(), "gemination-sec-case-"));
    try {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "sub", "hello.txt"), "inside\n");
      expect(() => canonicalizePath(join(root, "SUB"))).toThrow();
      writeFileSync(join(outsideDir, "hello.txt"), "outside\n");
      symlinkSync(outsideDir, join(root, "SUB"));
      expect(canonicalizePath(join(root, "sub", "hello.txt"))).toBe(
        join(realpathSync(root), "sub", "hello.txt"),
      );
      expect(() =>
        resolveSafePath(join(root, "SUB", "hello.txt"), [root], root, { configDir }),
      ).toThrow(SecurityError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("normalizes Unicode so a protected directory cannot be reached by its other form", () => {
    if (process.platform !== "darwin") return;
    const root = mkdtempSync(join(tmpdir(), "gemination-sec-norm-"));
    const protectedNfc = "\uACF5\uAC1C\uC124\uC815";
    const protectedNfd = protectedNfc.normalize("NFD");
    try {
      mkdirSync(join(root, protectedNfd));
      writeFileSync(join(root, protectedNfd, "secret.txt"), "secret\n");
      const protectedDir = join(root, protectedNfd);
      expect(canonicalizePath(join(root, protectedNfc, "secret.txt"))).toBe(
        join(realpathSync(root), protectedNfd, "secret.txt"),
      );
      for (const spelling of [protectedNfd, protectedNfc]) {
        expect(() =>
          resolveSafePath(join(root, spelling, "secret.txt"), [root], root, {
            configDir: protectedDir,
          }),
        ).toThrow(SecurityError);
      }
      expect(() =>
        resolveSafePath(join(root, protectedNfc, "new-secret.txt"), [root], root, {
          allowMissingLeaf: true,
          configDir: protectedDir,
        }),
      ).toThrow(SecurityError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("splits a POSIX path from the root", () => {
    const { root, segments } = splitAbsolutePath("/Users/indo/Documents", posix);
    expect(root).toBe("/");
    expect(segments).toEqual(["Users", "indo", "Documents"]);
  });
});

describe("checkCommandSafety", () => {
  test("allows normal development commands", () => {
    expect(() => checkCommandSafety("ls -la && git status")).not.toThrow();
    expect(() => checkCommandSafety("bun test tests")).not.toThrow();
    expect(() => checkCommandSafety("rm -rf ./dist")).not.toThrow();
    expect(() => checkCommandSafety("rm -rf /tmp/op-hotspot-build && bun test ~")).not.toThrow();
    expect(() => checkCommandSafety("rm -rf ./dist && echo --no-preserve-root")).not.toThrow();
    expect(() => checkCommandSafety('git commit -m "fix rm -rf / bug"')).not.toThrow();
    expect(() => checkCommandSafety('git commit -m "fix graceful shutdown"')).not.toThrow();
    expect(() => checkCommandSafety('git commit -m "fix; shutdown bug"')).not.toThrow();
    expect(() => checkCommandSafety("git commit -m 'handle reboot cleanly'")).not.toThrow();
    expect(() => checkCommandSafety("rg shutdown src/")).not.toThrow();
    expect(() => checkCommandSafety("grep -n poweroff src/app.ts")).not.toThrow();
    expect(() => checkCommandSafety('echo "halt and catch fire"')).not.toThrow();
    expect(() => checkCommandSafety("bun run shutdown-helper.ts")).not.toThrow();
    expect(() => checkCommandSafety("command -v reboot")).not.toThrow();
  });

  test("blocks catastrophic commands", () => {
    expect(() => checkCommandSafety("rm -rf /")).toThrow(SecurityError);
    expect(() => checkCommandSafety("/bin/rm -rf /")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rm -rf ~")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rm -rf $HOME")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rm -rf ${HOME}")).toThrow(SecurityError);
    expect(() => checkCommandSafety('rm -rf "$HOME/"')).toThrow(SecurityError);
    expect(() => checkCommandSafety("echo ok && rm -rf ~")).toThrow(SecurityError);
    expect(() => checkCommandSafety("echo ok; rm -rf /")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo rm -rf ~")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sh -c 'rm -rf ~'")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rm --no-preserve-root /tmp/foo")).toThrow(SecurityError);
    expect(() => checkCommandSafety("mkfs.ext4 /dev/sda1")).toThrow(SecurityError);
    expect(() => checkCommandSafety(":(){ :|:& };:")).toThrow(SecurityError);
    expect(() => checkCommandSafety("dd if=/dev/zero of=/dev/disk0")).toThrow(SecurityError);
    expect(() => checkCommandSafety("shutdown -h now")).toThrow(SecurityError);
    expect(() => checkCommandSafety("/sbin/shutdown -h now")).toThrow(SecurityError);
    expect(() => checkCommandSafety('"shutdown" -h now')).toThrow(SecurityError);
    expect(() => checkCommandSafety("'reboot'")).toThrow(SecurityError);
    expect(() => checkCommandSafety('shut""down -h now')).toThrow(SecurityError);
    expect(() => checkCommandSafety("re\\boot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo shutdown -h now")).toThrow(SecurityError);
    expect(() => checkCommandSafety('sudo "reboot"')).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo -n /usr/sbin/reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo -u root shutdown -h now")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo -nu root reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("env -u PATH reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("env -S reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("exec -a fake reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("$'\\''; reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("{ shutdown -h now; }")).toThrow(SecurityError);
    expect(() => checkCommandSafety("if reboot; then :; fi")).toThrow(SecurityError);
    expect(() => checkCommandSafety(">/dev/null reboot")).toThrow(SecurityError);
    expect(() => checkCommandSafety("FOO=1 poweroff")).toThrow(SecurityError);
    expect(() => checkCommandSafety("echo ok && halt")).toThrow(SecurityError);
    expect(() => checkCommandSafety("if true; then shutdown -h now; fi")).toThrow(SecurityError);
    expect(() => checkCommandSafety('echo "$(reboot)"')).toThrow(SecurityError);
    expect(() => checkCommandSafety('echo "`poweroff`"')).toThrow(SecurityError);
    expect(() => checkCommandSafety("C:\\Windows\\System32\\shutdown.exe /s /t 0")).toThrow(SecurityError);
    expect(() => checkCommandSafety("Remove-Item -Recurse -Force C:\\")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rd /s /q C:\\Windows")).toThrow(SecurityError);
    expect(() => checkCommandSafety("rd /q /s C:\\Windows")).toThrow(SecurityError);
    expect(() => checkCommandSafety('Remove-Item "C:\\"`\n-Recurse -Force')).toThrow(SecurityError);
    expect(() => checkCommandSafety("Stop-Computer -Force")).toThrow(SecurityError);
  });

  test("blocks stopping Gemination's own service but allows in-place restarts", () => {
    // The 2026-12-13 incident: the shell died with the service, so bootstrap never ran.
    expect(() =>
      checkCommandSafety(
        "nohup sh -c 'sleep 2; launchctl bootout gui/$(id -u)/com.gemination.agent 2>/dev/null || true; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gemination.agent.plist' >/dev/null 2>&1 &",
      ),
    ).toThrow(/kickstart -k/);
    expect(() => checkCommandSafety("launchctl unload ~/Library/LaunchAgents/com.gemination.agent.plist")).toThrow(SecurityError);
    expect(() => checkCommandSafety("launchctl remove com.gemination.agent.work")).toThrow(SecurityError);
    expect(() => checkCommandSafety("launchctl stop com.gemination.agent")).toThrow(SecurityError);
    expect(() => checkCommandSafety('/bin/launchctl bootout "gui/501/com.gemination.agent"')).toThrow(SecurityError);
    expect(() => checkCommandSafety('launchctl bootout "gui/$(id -u)/com.gemination.agent"')).toThrow(SecurityError);
    expect(() => checkCommandSafety("launchctl bootout gui/$(id -u)/com.gemination.agent")).toThrow(SecurityError);
    expect(() => checkCommandSafety("(launchctl bootout gui/501/com.gemination.agent)")).toThrow(SecurityError);
    expect(() => checkCommandSafety("launchctl asuser 501 launchctl stop com.gemination.agent")).toThrow(SecurityError);
    expect(() => checkCommandSafety("launchctl bootout gui/501")).toThrow(SecurityError);
    expect(() => checkCommandSafety("nohup sh -c 'sleep 2; launchctl bootout gui/$(id -u)/com.gemination.agent'")).toThrow(SecurityError);
    expect(() => checkCommandSafety("bash -lc 'launchctl bootout gui/501/com.gemination.agent'")).toThrow(SecurityError);
    expect(() => checkCommandSafety("systemctl --user stop gemination")).toThrow(SecurityError);
    expect(() => checkCommandSafety("systemctl --user disable --now gemination-work.service")).toThrow(SecurityError);
    expect(() => checkCommandSafety("sudo /usr/bin/systemctl --user --now disable gemination.service")).toThrow(SecurityError);

    expect(() => checkCommandSafety("launchctl kickstart -k gui/$(id -u)/com.gemination.agent")).not.toThrow();
    expect(() => checkCommandSafety("launchctl print gui/501/com.gemination.agent")).not.toThrow();
    expect(() => checkCommandSafety("launchctl bootout gui/501/com.example.other")).not.toThrow();
    expect(() => checkCommandSafety("launchctl bootout gui/501/com.example.other; echo com.gemination.agent")).not.toThrow();
    expect(() => checkCommandSafety("git commit -m 'launchctl bootout gui/501/com.gemination.agent'")).not.toThrow();
    expect(() => checkCommandSafety("command -v launchctl")).not.toThrow();
    expect(() => checkCommandSafety("systemctl --user restart gemination")).not.toThrow();
    expect(() => checkCommandSafety("systemctl --user status gemination")).not.toThrow();
    expect(() => checkCommandSafety("systemctl --user disable gemination")).not.toThrow();
  });

  test("isPathInside handles Windows case-insensitive paths, macOS case-insensitive denied checks, and separator boundaries", () => {
    expect(isPathInside("c:\\users\\alice\\Project\\sub\\file.ts", "C:\\Users\\Alice\\project", "win32")).toBe(true);
    expect(isPathInside("C:\\Users\\Alice\\project-other\\file.ts", "C:\\Users\\Alice\\project", "win32")).toBe(false);
    expect(isPathInside("/Users/alice/project", "/Users/alice/project", "darwin")).toBe(true);
    expect(isPathInside("/Users/alice/project/sub/file.ts", "/Users/alice/project", "darwin")).toBe(true);
    expect(isPathInside("/Users/alice/project-other", "/Users/alice/project", "darwin")).toBe(false);

    if (process.platform === "darwin" || process.platform === "win32") {
      const home = homedir();
      expect(() =>
        resolveSafePath(join(home, ".NPMRC"), [home], home, { allowMissingLeaf: true, configDir }),
      ).toThrow(SecurityError);
    }

    expect(isPathInside("/Users/alice/.ſsh/id_rsa", "/Users/alice/.ssh", "darwin", true)).toBe(true);
    expect(isPathInside("C:\\Users\\alice\\.npmrc.", "C:\\Users\\alice\\.npmrc", "win32")).toBe(true);
    expect(isPathInside("C:\\Users\\alice\\.npmrc::$DATA", "C:\\Users\\alice\\.npmrc", "win32")).toBe(true);
    expect(normalizeWin32ComparisonPath("\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data:stream.")).toBe(
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data",
    );
    expect(normalizeWin32ComparisonPath("\\\\.\\UNC\\server\\share\\file.txt ")).toBe("\\\\server\\share\\file.txt");

    const darwinDenied = getSensitiveDeniedPaths(configDir, "darwin");
    expect(darwinDenied.some((p) => p.includes("Brave-Browser"))).toBe(true);
    expect(darwinDenied.some((p) => p.includes("Microsoft Edge"))).toBe(true);
    expect(darwinDenied.some((p) => p.includes("Chrome Canary"))).toBe(true);
    expect(darwinDenied.some((p) => p.endsWith("Safari"))).toBe(true);
    expect(darwinDenied.some((p) => p.endsWith(join("gemination")))).toBe(true);

    const winDenied = getSensitiveDeniedPaths(configDir, "win32");
    expect(winDenied.some((p) => p.includes("Chromium"))).toBe(true);
    expect(winDenied.some((p) => p.includes("Chrome SxS"))).toBe(true);

    const linuxDenied = getSensitiveDeniedPaths(configDir, "linux");
    expect(linuxDenied.some((p) => p.includes("Brave-Browser"))).toBe(true);
    expect(linuxDenied.some((p) => p.includes("microsoft-edge"))).toBe(true);
    expect(linuxDenied.some((p) => p.endsWith(join("state", "gemination")) || p.endsWith("gemination"))).toBe(true);
  });
});

describe("configDir and audit masking", () => {
  test("getConfigDir falls back on empty values and rejects literal undefined/null", () => {
    const prev = process.env.GEMINATION_CONFIG_DIR;
    try {
      process.env.GEMINATION_CONFIG_DIR = "";
      expect(getConfigDir("")).toBe(join(homedir(), ".config", "gemination"));
      expect(() => getConfigDir("undefined")).toThrow();
      expect(() => getConfigDir("null")).toThrow();
    } finally {
      if (prev === undefined) delete process.env.GEMINATION_CONFIG_DIR;
      else process.env.GEMINATION_CONFIG_DIR = prev;
    }
  });

  test("keeps persisted folder approvals pinned until the owner approves a new destination", () => {
    const pinned = join(workspaceDir, "sub");
    const unchanged = join(workspaceDir, "unchanged");
    const selected = join(workspaceDir, "selected folder");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    mkdirSync(unchanged);
    symlinkSync(pinned, selected, linkType);
    const config = { ...defaultConfig(), roots: addApprovedRoot([unchanged], selected) };
    saveConfig(config, configDir);
    expect(loadConfig(configDir).roots).toEqual([unchanged, pinned]);

    renameSync(pinned, join(workspaceDir, "previous folder"));
    symlinkSync(outsideDir, pinned, linkType);
    const reloaded = loadConfig(configDir);
    saveConfig({ ...reloaded, allowWrite: false }, configDir);
    expect(loadConfig(configDir).roots).toEqual([unchanged, pinned]);
    expect(() => resolveSafePath(join(selected, "secret.txt"), reloaded.roots, unchanged, { configDir })).toThrow(SecurityError);
    expect(resolveSafePath(unchanged, reloaded.roots, unchanged, { configDir })).toBe(unchanged);

    const rootApprovals = addApprovedRoot(reloaded.roots, selected);
    saveConfig({ ...reloaded, roots: removeApprovedRoot(rootApprovals, pinned) }, configDir);
    const reapproved = loadConfig(configDir).roots;
    expect(reapproved).toEqual([unchanged, outsideDir]);
    expect(resolveSafePath(join(selected, "secret.txt"), reapproved, unchanged, { configDir })).toBe(join(outsideDir, "secret.txt"));
  });

  test("an explicitly empty persisted approval list grants no default workspace", () => {
    saveConfig({ ...defaultConfig(), roots: [] }, configDir);
    expect(loadConfig(configDir).roots).toEqual([]);
  });

  test("AuditLogger redacts API keys and Gemination tokens before writing", () => {
    const audit = new AuditLogger(configDir);
    const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
    audit.log({
      tool: "run_command",
      ok: true,
      durationMs: 5,
      summary: `run: curl -H "Authorization: Bearer gma_abcdefghijklmnop12345" && echo ${fakeKey}`,
    });
    const raw = readFileSync(join(configDir, "audit.jsonl"), "utf8");
    expect(raw).not.toContain(fakeKey);
    expect(raw).not.toContain("gma_abcdefghijklmnop12345");
  });
});
