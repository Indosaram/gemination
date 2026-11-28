//! Length-prefixed JSON sidecar for the rotation core.
//!
//! Wire format: 4-byte big-endian length + UTF-8 JSON body, repeated. One request per frame, one
//! response per frame, in order. The sidecar keeps the work-context store in memory and is
//! stateless otherwise: the TypeScript side owns all persistence, so a crash loses nothing.

use std::collections::HashMap;
use std::io::{self, Read, Write};

use rotation_core::{
    apply_failure, apply_success, build_snapshot, classify_failure, normalize_order,
    resolve_selection, AccountsState, ContextStore, FailureSignal, Handoff, ProfileMeta,
    RotationPolicy, WorkContext, WorkContextPatch,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", tag = "op")]
enum Request {
    #[serde(rename_all = "camelCase")]
    Ping { id: Option<u64> },
    #[serde(rename_all = "camelCase")]
    Select {
        id: Option<u64>,
        state: AccountsState,
        names: Vec<String>,
        now: i64,
    },
    #[serde(rename_all = "camelCase")]
    Snapshot {
        id: Option<u64>,
        base_dir: String,
        profiles_root: String,
        state: AccountsState,
        names: Vec<String>,
        profiles: HashMap<String, ProfileMeta>,
        now: i64,
        #[serde(default)]
        policy: RotationPolicy,
    },
    #[serde(rename_all = "camelCase")]
    Success {
        id: Option<u64>,
        state: AccountsState,
        account: String,
        now: i64,
    },
    #[serde(rename_all = "camelCase")]
    Failure {
        id: Option<u64>,
        state: AccountsState,
        account: String,
        #[serde(default)]
        signal: Option<String>,
        #[serde(default)]
        status: Option<u16>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        retry_after_ms: Option<i64>,
        now: i64,
    },
    #[serde(rename_all = "camelCase")]
    Classify {
        id: Option<u64>,
        #[serde(default)]
        signal: Option<String>,
        #[serde(default)]
        status: Option<u16>,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ContextGet {
        id: Option<u64>,
        work_key: String,
    },
    #[serde(rename_all = "camelCase")]
    ContextPut {
        id: Option<u64>,
        work_key: String,
        #[serde(default)]
        patch: WorkContextPatch,
        #[serde(default)]
        account: Option<String>,
        now: i64,
    },
    #[serde(rename_all = "camelCase")]
    ContextDelete {
        id: Option<u64>,
        work_key: String,
    },
    #[serde(rename_all = "camelCase")]
    ContextList {
        id: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Shutdown {
        id: Option<u64>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Response<'a, T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
}

fn ok<T: Serialize>(id: Option<u64>, result: T) -> Response<'static, T> {
    Response {
        ok: true,
        id,
        result: Some(result),
        error: None,
    }
}

fn err<T: Serialize>(id: Option<u64>, message: &'static str) -> Response<'static, T> {
    Response {
        ok: false,
        id,
        result: None,
        error: Some(message),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PingResult {
    name: &'static str,
    version: &'static str,
    protocol: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShutdownResult {
    stopped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FailureResult {
    signal: FailureSignal,
    state: AccountsState,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ContextListResult {
    contexts: Vec<WorkContext>,
    count: usize,
}

fn read_frame(reader: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let length = u32::from_be_bytes(header) as usize;
    if length > 32 * 1024 * 1024 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;
    Ok(Some(body))
}

fn write_frame(writer: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    writer.write_all(&(payload.len() as u32).to_be_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut contexts = ContextStore::default();

    while let Some(frame) = read_frame(&mut reader)? {
        let request: Request = match serde_json::from_slice(&frame) {
            Ok(parsed) => parsed,
            Err(_) => {
                let body = serde_json::to_vec(&err::<()>(None, "invalid_json"))?;
                write_frame(&mut writer, &body)?;
                continue;
            }
        };

        let (id, response) = match request {
            Request::Ping { id } => (
                id,
                serde_json::to_vec(&ok(
                    id,
                    PingResult {
                        name: "rotation-core",
                        version: env!("CARGO_PKG_VERSION"),
                        protocol: 1,
                    },
                ))?,
            ),
            Request::Select {
                id,
                state,
                names,
                now,
            } => {
                let selection = resolve_selection(&state, &names, now);
                (id, serde_json::to_vec(&ok(id, selection))?)
            }
            Request::Snapshot {
                id,
                base_dir,
                profiles_root,
                state,
                names,
                profiles,
                now,
                policy,
            } => {
                let snapshot = build_snapshot(
                    &base_dir,
                    &profiles_root,
                    &state,
                    &names,
                    &profiles,
                    now,
                    &policy,
                );
                (id, serde_json::to_vec(&ok(id, snapshot))?)
            }
            Request::Success {
                id,
                mut state,
                account,
                now,
            } => {
                apply_success(&mut state, &account, now);
                (id, serde_json::to_vec(&ok(id, state))?)
            }
            Request::Failure {
                id,
                mut state,
                account,
                signal,
                status,
                text,
                retry_after_ms,
                now,
            } => {
                let signal = classify_failure(signal.as_deref(), status, text.as_deref());
                apply_failure(&mut state, &account, signal, retry_after_ms, now);
                (
                    id,
                    serde_json::to_vec(&ok(
                        id,
                        FailureResult {
                            signal,
                            state,
                        },
                    ))?,
                )
            }
            Request::Classify {
                id,
                signal,
                status,
                text,
            } => {
                let signal = classify_failure(signal.as_deref(), status, text.as_deref());
                (id, serde_json::to_vec(&ok(id, signal))?)
            }
            Request::ContextGet { id, work_key } => {
                let context = contexts.get(&work_key).cloned();
                (id, serde_json::to_vec(&ok(id, context))?)
            }
            Request::ContextPut {
                id,
                work_key,
                patch,
                account,
                now,
            } => {
                let mut context = contexts.get(&work_key).cloned().unwrap_or(WorkContext {
                    work_key: work_key.clone(),
                    ..Default::default()
                });
                context.merge(patch, now, account.as_deref());
                let stored = context.clone();
                contexts.put(context);
                (id, serde_json::to_vec(&ok(id, stored))?)
            }
            Request::ContextDelete { id, work_key } => {
                let removed = contexts.remove(&work_key);
                (id, serde_json::to_vec(&ok(id, removed))?)
            }
            Request::ContextList { id } => {
                let all = contexts.list();
                let payload = ContextListResult {
                    contexts: all.into_iter().cloned().collect(),
                    count: contexts.len(),
                };
                (id, serde_json::to_vec(&ok(id, payload))?)
            }
            Request::Shutdown { id } => {
                let body = serde_json::to_vec(&ok(id, ShutdownResult { stopped: true }))?;
                write_frame(&mut writer, &body)?;
                return Ok(());
            }
        };

        let _ = id;
        write_frame(&mut writer, &response)?;
    }

    Ok(())
}

/// Keeps the unused-import warning honest: `normalize_order` and `Handoff` are part of the public
/// core surface the TypeScript side documents.
#[allow(dead_code)]
fn _core_surface(state: &AccountsState, names: &[String]) -> (Vec<String>, Option<Handoff>) {
    (normalize_order(state, names), None)
}
