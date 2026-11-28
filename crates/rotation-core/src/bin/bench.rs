//! Benchmarks for the rotation hot paths: selection, cooldown, snapshot serialization, context.
//!
//! Run: `cargo run --release --bin rotation-core-bench`
//!
//! Numbers are printed as one JSON object so the report can quote them verbatim.

use std::collections::HashMap;
use std::hint::black_box;
use std::time::Instant;

use rotation_core::{
    apply_failure, apply_success, build_snapshot, classify_failure, compute_cooldown, resolve_selection,
    AccountRecord, AccountsState, ContextStore, FailureSignal, ProfileMeta, RotationPolicy, WorkContext,
    WorkContextPatch,
};

const ITERATIONS: u64 = 100_000;

fn percentile(sorted: &[u128], pct: f64) -> u128 {
    if sorted.is_empty() {
        return 0;
    }
    let index = ((sorted.len() as f64 - 1.0) * pct / 100.0).round() as usize;
    sorted[index.min(sorted.len() - 1)]
}

fn bench<F: FnMut()>(mut body: F) -> (f64, u128, u128) {
    let mut samples = Vec::with_capacity(ITERATIONS as usize);
    for _ in 0..ITERATIONS {
        let started = Instant::now();
        body();
        samples.push(started.elapsed().as_nanos());
    }
    samples.sort_unstable();
    let total: u128 = samples.iter().sum();
    let per_op_ns = total as f64 / ITERATIONS as f64;
    (per_op_ns, percentile(&samples, 50.0), percentile(&samples, 99.0))
}

fn state_with_accounts(count: usize, cooling: usize, now: i64) -> (AccountsState, Vec<String>) {
    let mut state = AccountsState::default();
    let mut names = Vec::with_capacity(count);
    for index in 0..count {
        let name = format!("acct{index}");
        let mut record = AccountRecord {
            consecutive_failures: 1,
            ..Default::default()
        };
        if index < cooling {
            record.cooldown_until = Some(now + 600_000);
        }
        state.accounts.insert(name.clone(), record);
        state.order.push(name.clone());
        names.push(name);
    }
    state.active = names.first().cloned();
    (state, names)
}

fn main() {
    let now = 1_764_000_000_000_i64;

    // 1. Selection, 3 accounts, active available (the common sticky path).
    let (state3, names3) = state_with_accounts(3, 0, now);
    let (select3, select3_p50, select3_p99) = bench(|| {
        let selection = resolve_selection(black_box(&state3), black_box(&names3), black_box(now));
        black_box(selection);
    });

    // 2. Selection, 3 accounts, active cooling (rotation walk).
    let (state3_cool, names3_cool) = state_with_accounts(3, 1, now);
    let (select_rotate, _, _) = bench(|| {
        let selection = resolve_selection(black_box(&state3_cool), black_box(&names3_cool), black_box(now));
        black_box(selection);
    });

    // 3. Selection, 12 accounts, all cooling (worst case: full scan + earliest-ready).
    let (state12, names12) = state_with_accounts(12, 12, now);
    let (select_all_cooling, _, _) = bench(|| {
        let selection = resolve_selection(black_box(&state12), black_box(&names12), black_box(now));
        black_box(selection);
    });

    // 4. Cooldown computation with backoff exponent 6.
    let (cooldown, _, _) = bench(|| {
        let value = compute_cooldown(black_box(FailureSignal::QuotaExceeded), 6, None, black_box(now));
        black_box(value);
    });

    // 5. Full status snapshot: 3 accounts + serialization to JSON.
    let profiles: HashMap<String, ProfileMeta> = names3
        .iter()
        .map(|name| {
            (
                name.clone(),
                ProfileMeta {
                    config_dir: format!("/tmp/gemination/profiles/{name}"),
                    browser_profile_dir: format!("/tmp/gemination/profiles/{name}/browser-profile"),
                    browser_profile_initialized: true,
                },
            )
        })
        .collect();
    let policy = RotationPolicy::default();
    let (snapshot, _, _) = bench(|| {
        let snap = build_snapshot(
            black_box("/tmp/gemination"),
            black_box("/tmp/gemination/profiles"),
            black_box(&state3),
            black_box(&names3),
            black_box(&profiles),
            black_box(now),
            black_box(&policy),
        );
        let encoded = serde_json::to_vec(&snap).expect("serialize snapshot");
        black_box(encoded);
    });

    // 6. Failure classification from raw Gemini Web response text.
    let sample = "Gemini quota exceeded: you have reached your daily usage limit for this account";
    let (classify, _, _) = bench(|| {
        let signal = classify_failure(None, Some(429), Some(black_box(sample)));
        black_box(signal);
    });

    // 7. Work-context lookup, 500 stored contexts.
    let mut store = ContextStore::default();
    for index in 0..500 {
        store.put(WorkContext {
            work_key: format!("work-{index}"),
            updated_at: now - index as i64,
            last_progress_summary: format!("progress {index}"),
            open_files: vec!["src/a.ts".into(), "src/b.ts".into()],
            ..Default::default()
        });
    }
    let (context_get, _, _) = bench(|| {
        let found = store.get(black_box("work-250"));
        black_box(found.is_some());
    });

    // 8. Work-context merge (record progress + open file + handoff).
    let (context_put, _, _) = bench(|| {
        let mut context = WorkContext {
            work_key: "bench".into(),
            ..Default::default()
        };
        context.merge(
            WorkContextPatch {
                last_progress_summary: Some("halfway".into()),
                open_files: Some(vec!["src/a.ts".into()]),
                thread_id: Some("thread-1".into()),
                ..Default::default()
            },
            now,
            Some("acct0"),
        );
        black_box(context);
    });

    // 9. Success/failure application (registry mutation + rotation step).
    let (apply_failure_ns, _, _) = bench(|| {
        let mut state = state3.clone();
        apply_failure(&mut state, black_box("acct0"), FailureSignal::QuotaExceeded, None, now);
        black_box(state);
    });
    let (apply_success_ns, _, _) = bench(|| {
        let mut state = state3_cool.clone();
        apply_success(&mut state, black_box("acct1"), now);
        black_box(state);
    });

    let report = serde_json::json!({
        "iterations": ITERATIONS,
        "machine": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "select_active_available_ns": select3,
        "select_active_available_p50_ns": select3_p50,
        "select_active_available_p99_ns": select3_p99,
        "select_rotation_walk_ns": select_rotate,
        "select_all_cooling_12_ns": select_all_cooling,
        "cooldown_backoff_ns": cooldown,
        "snapshot_build_and_serialize_ns": snapshot,
        "classify_failure_ns": classify,
        "context_get_500_ns": context_get,
        "context_merge_ns": context_put,
        "apply_failure_ns": apply_failure_ns,
        "apply_success_ns": apply_success_ns,
        "ops_per_sec_select": (1e9 / select3).round(),
        "ops_per_sec_context_get": (1e9 / context_get).round(),
    });
    println!("{}", serde_json::to_string_pretty(&report).expect("serialize report"));
}
