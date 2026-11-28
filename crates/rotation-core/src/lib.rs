//! Pure rotation logic shared by the sidecar loop and the benchmark binary.
//!
//! Everything here is filesystem-free and clock-free: callers pass `now` (unix millis) and the
//! profile metadata they already read. That keeps the core deterministic and testable, and lets the
//! TypeScript side own persistence while the hot paths run here.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

pub const COOLDOWN_QUOTA_BASE_MS: i64 = 30 * 60_000;
pub const COOLDOWN_QUOTA_CAP_MS: i64 = 6 * 3_600_000;
pub const COOLDOWN_RATE_BASE_MS: i64 = 60_000;
pub const COOLDOWN_RATE_CAP_MS: i64 = 30 * 60_000;
pub const COOLDOWN_LOGIN_BASE_MS: i64 = 12 * 3_600_000;
pub const COOLDOWN_LOGIN_CAP_MS: i64 = 24 * 3_600_000;
pub const COOLDOWN_BLOCKED_BASE_MS: i64 = 15 * 60_000;
pub const COOLDOWN_BLOCKED_CAP_MS: i64 = 2 * 3_600_000;
pub const COOLDOWN_UNKNOWN_BASE_MS: i64 = 5 * 60_000;
pub const COOLDOWN_UNKNOWN_CAP_MS: i64 = 60 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureSignal {
    QuotaExceeded,
    RateLimited,
    LoginExpired,
    Blocked,
    Unknown,
}

impl FailureSignal {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "quota_exceeded" => Some(Self::QuotaExceeded),
            "rate_limited" => Some(Self::RateLimited),
            "login_expired" => Some(Self::LoginExpired),
            "blocked" => Some(Self::Blocked),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::QuotaExceeded => "quota_exceeded",
            Self::RateLimited => "rate_limited",
            Self::LoginExpired => "login_expired",
            Self::Blocked => "blocked",
            Self::Unknown => "unknown",
        }
    }

    pub fn policy(&self) -> (i64, i64) {
        match self {
            Self::QuotaExceeded => (COOLDOWN_QUOTA_BASE_MS, COOLDOWN_QUOTA_CAP_MS),
            Self::RateLimited => (COOLDOWN_RATE_BASE_MS, COOLDOWN_RATE_CAP_MS),
            Self::LoginExpired => (COOLDOWN_LOGIN_BASE_MS, COOLDOWN_LOGIN_CAP_MS),
            Self::Blocked => (COOLDOWN_BLOCKED_BASE_MS, COOLDOWN_BLOCKED_CAP_MS),
            Self::Unknown => (COOLDOWN_UNKNOWN_BASE_MS, COOLDOWN_UNKNOWN_CAP_MS),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CooldownSource {
    RetryAfter,
    Backoff,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure_signal: Option<FailureSignal>,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_source: Option<CooldownSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires_reauth: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsState {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default = "default_true")]
    pub rotation_enabled: bool,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default)]
    pub order: Vec<String>,
    #[serde(default)]
    pub accounts: BTreeMap<String, AccountRecord>,
}

fn default_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

impl Default for AccountsState {
    fn default() -> Self {
        Self {
            version: default_version(),
            rotation_enabled: true,
            active: None,
            order: Vec::new(),
            accounts: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SelectionReason {
    NoAccounts,
    Active,
    Rotated,
    AllCooling,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub account: Option<String>,
    pub reason: SelectionReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub earliest_ready_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cooldown {
    pub cooldown_until: i64,
    pub cooldown_source: CooldownSource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationPolicy {
    pub poll_interval_ms: i64,
    pub poll_max_interval_ms: i64,
    pub wait_max_ms: i64,
}

impl Default for RotationPolicy {
    fn default() -> Self {
        Self {
            poll_interval_ms: 60_000,
            poll_max_interval_ms: 900_000,
            wait_max_ms: 600_000,
        }
    }
}

/// Profile metadata the TypeScript side already read (paths + login state); no fs access here.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMeta {
    pub config_dir: String,
    pub browser_profile_dir: String,
    #[serde(default)]
    pub browser_profile_initialized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub name: String,
    pub config_dir: String,
    pub browser_profile_dir: String,
    pub browser_profile_initialized: bool,
    pub active: bool,
    pub selected: bool,
    pub available: bool,
    pub last_success_at: Option<String>,
    pub last_failure_at: Option<String>,
    pub last_failure_signal: Option<FailureSignal>,
    pub consecutive_failures: u32,
    pub cooldown_until: Option<String>,
    pub cooldown_source: Option<CooldownSource>,
    pub cooldown_remaining_ms: i64,
    pub requires_reauth: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub base_dir: String,
    pub profiles_root: String,
    pub rotation_enabled: bool,
    pub state: String,
    pub active: Option<String>,
    pub selected: Option<String>,
    pub selection_reason: SelectionReason,
    pub next_retry_at: Option<String>,
    pub policy: RotationPolicy,
    pub accounts: Vec<AccountStatus>,
}

pub fn normalize_order(state: &AccountsState, names: &[String]) -> Vec<String> {
    let mut ordered: Vec<String> = Vec::with_capacity(names.len() + state.order.len());
    for name in &state.order {
        if names.iter().any(|n| n == name) && !ordered.contains(name) {
            ordered.push(name.clone());
        }
    }
    for name in names {
        if !ordered.contains(name) {
            ordered.push(name.clone());
        }
    }
    ordered
}

pub fn is_available(record: Option<&AccountRecord>, now: i64) -> bool {
    match record.and_then(|r| r.cooldown_until) {
        None => true,
        Some(until) => until <= now,
    }
}

/// A cooldown that merely expired is not recovery evidence: a recorded success after the last
/// failure is.
pub fn has_recovery_evidence(record: Option<&AccountRecord>) -> bool {
    let Some(record) = record else { return true };
    let Some(last_failure_at) = record.last_failure_at else {
        return true;
    };
    matches!(record.last_success_at, Some(last_success_at) if last_success_at >= last_failure_at)
}

pub fn resolve_selection(state: &AccountsState, names: &[String], now: i64) -> Selection {
    if names.is_empty() {
        return Selection {
            account: None,
            reason: SelectionReason::NoAccounts,
            earliest_ready_at: None,
        };
    }
    let order = normalize_order(state, names);
    let active = state
        .active
        .as_ref()
        .filter(|name| order.iter().any(|n| n == *name))
        .cloned();

    if let Some(active_name) = &active {
        if is_available(state.accounts.get(active_name), now) {
            return Selection {
                account: Some(active_name.clone()),
                reason: SelectionReason::Active,
                earliest_ready_at: None,
            };
        }
    }

    let start_index = active
        .as_ref()
        .and_then(|name| order.iter().position(|n| n == name))
        .map(|index| index + 1)
        .unwrap_or(0);

    for step in 0..order.len() {
        let candidate = &order[(start_index + step) % order.len()];
        if is_available(state.accounts.get(candidate), now) {
            return Selection {
                account: Some(candidate.clone()),
                reason: SelectionReason::Rotated,
                earliest_ready_at: None,
            };
        }
    }

    let earliest_ready_at = order
        .iter()
        .filter_map(|name| state.accounts.get(name).and_then(|r| r.cooldown_until))
        .min();

    Selection {
        account: None,
        reason: SelectionReason::AllCooling,
        earliest_ready_at,
    }
}

pub fn compute_cooldown(
    signal: FailureSignal,
    consecutive_failures: u32,
    retry_after_ms: Option<i64>,
    now: i64,
) -> Cooldown {
    let (base, cap) = signal.policy();
    if let Some(retry_after) = retry_after_ms {
        if retry_after >= 0 {
            return Cooldown {
                cooldown_until: now + retry_after.clamp(1_000, cap),
                cooldown_source: CooldownSource::RetryAfter,
            };
        }
    }
    let exponent = consecutive_failures.saturating_sub(1).min(30);
    let backoff = base.saturating_mul(1_i64 << exponent).min(cap);
    Cooldown {
        cooldown_until: now + backoff,
        cooldown_source: CooldownSource::Backoff,
    }
}

fn next_active_after_failure(state: &mut AccountsState, failed_name: &str, now: i64) {
    if !state.rotation_enabled {
        return;
    }
    if state.active.as_deref() != Some(failed_name) {
        return;
    }
    let names: Vec<String> = state.accounts.keys().cloned().collect();
    let order = normalize_order(state, &names);
    let Some(start_index) = order.iter().position(|n| n == failed_name) else {
        return;
    };
    for step in 1..=order.len() {
        let candidate = &order[(start_index + step) % order.len()];
        if candidate == failed_name {
            continue;
        }
        if is_available(state.accounts.get(candidate), now) {
            state.active = Some(candidate.clone());
            return;
        }
    }
    // Every other account is cooling too: keep the pointer so whichever recovers first is used.
    state.active = Some(failed_name.to_string());
}

pub fn apply_success(state: &mut AccountsState, name: &str, now: i64) {
    let record = state.accounts.entry(name.to_string()).or_default();
    record.last_success_at = Some(now);
    record.consecutive_failures = 0;
    record.cooldown_until = None;
    record.cooldown_source = None;
    record.requires_reauth = None;
    state.active = Some(name.to_string());
    if !state.order.iter().any(|n| n == name) {
        state.order.push(name.to_string());
    }
}

pub fn apply_failure(
    state: &mut AccountsState,
    name: &str,
    signal: FailureSignal,
    retry_after_ms: Option<i64>,
    now: i64,
) {
    let (failures, cooldown) = {
        let record = state.accounts.entry(name.to_string()).or_default();
        record.consecutive_failures = record.consecutive_failures.saturating_add(1);
        record.last_failure_at = Some(now);
        record.last_failure_signal = Some(signal);
        let cooldown = compute_cooldown(signal, record.consecutive_failures, retry_after_ms, now);
        record.cooldown_until = Some(cooldown.cooldown_until);
        record.cooldown_source = Some(cooldown.cooldown_source);
        record.requires_reauth = if signal == FailureSignal::LoginExpired {
            Some(true)
        } else {
            None
        };
        (record.consecutive_failures, cooldown)
    };
    let _ = (failures, cooldown);
    next_active_after_failure(state, name, now);
}

pub fn classify_failure(signal: Option<&str>, status: Option<u16>, text: Option<&str>) -> FailureSignal {
    if let Some(named) = signal.and_then(FailureSignal::parse) {
        return named;
    }
    let haystack = text.unwrap_or("").to_lowercase();
    let has = |patterns: &[&str]| patterns.iter().any(|p| haystack.contains(p));

    if matches!(status, Some(401) | Some(403))
        && has(&["sign in", "login", "session", "credential", "expired", "재로그인", "로그인", "세션"])
    {
        return FailureSignal::LoginExpired;
    }
    if has(&[
        "captcha",
        "unusual traffic",
        "verify you are human",
        "automated queries",
        "비정상적인 트래픽",
        "차단",
        "로봇",
    ]) {
        return FailureSignal::Blocked;
    }
    if has(&["quota", "usage limit", "limit exceeded", "out of quota", "한도", "할당량", "소진", "사용량 한도"]) {
        return FailureSignal::QuotaExceeded;
    }
    if status == Some(429) || has(&["rate limit", "too many requests", "요청이 너무 많"]) {
        return FailureSignal::RateLimited;
    }
    if has(&["sign in again", "login required", "session expired", "재로그인", "다시 로그인", "로그인이 필요"]) {
        return FailureSignal::LoginExpired;
    }
    FailureSignal::Unknown
}

/// RFC3339 millisecond rendering without pulling a date crate.
pub fn iso_millis(value: i64) -> String {
    let secs = value.div_euclid(1_000);
    let millis = value.rem_euclid(1_000);
    let days = secs.div_euclid(86_400);
    let time_of_day = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = time_of_day / 3_600;
    let minute = (time_of_day % 3_600) / 60;
    let second = time_of_day % 60;
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    )
}

/// Howard Hinnant's days-to-civil algorithm.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn iso_opt(value: Option<i64>) -> Option<String> {
    value.map(iso_millis)
}

pub fn build_snapshot(
    base_dir: &str,
    profiles_root: &str,
    state: &AccountsState,
    names: &[String],
    profiles: &HashMap<String, ProfileMeta>,
    now: i64,
    policy: &RotationPolicy,
) -> Snapshot {
    let order = normalize_order(state, names);
    let selection = resolve_selection(state, names, now);
    let active = state
        .active
        .as_ref()
        .filter(|name| order.iter().any(|n| n == *name))
        .cloned();

    let accounts: Vec<AccountStatus> = order
        .iter()
        .map(|name| {
            let record = state.accounts.get(name);
            let meta = profiles.get(name).cloned().unwrap_or_default();
            let cooldown_until = record.and_then(|r| r.cooldown_until);
            AccountStatus {
                name: name.clone(),
                config_dir: meta.config_dir,
                browser_profile_dir: meta.browser_profile_dir,
                browser_profile_initialized: meta.browser_profile_initialized,
                active: active.as_deref() == Some(name.as_str()),
                selected: selection.account.as_deref() == Some(name.as_str()),
                available: is_available(record, now),
                last_success_at: iso_opt(record.and_then(|r| r.last_success_at)),
                last_failure_at: iso_opt(record.and_then(|r| r.last_failure_at)),
                last_failure_signal: record.and_then(|r| r.last_failure_signal),
                consecutive_failures: record.map(|r| r.consecutive_failures).unwrap_or(0),
                cooldown_until: iso_opt(cooldown_until),
                cooldown_source: record.and_then(|r| r.cooldown_source),
                cooldown_remaining_ms: cooldown_until
                    .filter(|until| *until > now)
                    .map(|until| until - now)
                    .unwrap_or(0),
                requires_reauth: record.and_then(|r| r.requires_reauth).unwrap_or(false),
                browser: record.and_then(|r| r.browser.clone()),
                profile_ref: record.and_then(|r| r.profile_ref.clone()),
                profile_label: record.and_then(|r| r.profile_label.clone()),
                login_state: record.and_then(|r| r.login_state.clone()),
            }
        })
        .collect();

    let state_label = if order.is_empty() {
        "no-accounts"
    } else if selection.account.is_some() {
        "ready"
    } else {
        "waiting_for_quota"
    };

    Snapshot {
        base_dir: base_dir.to_string(),
        profiles_root: profiles_root.to_string(),
        rotation_enabled: state.rotation_enabled,
        state: state_label.to_string(),
        active,
        selected: selection.account,
        selection_reason: selection.reason,
        next_retry_at: if state_label == "waiting_for_quota" {
            iso_opt(selection.earliest_ready_at)
        } else {
            None
        },
        policy: policy.clone(),
        accounts,
    }
}

// ---------------------------------------------------------------------------
// Work-scoped context (per work key, not per account: several accounts carry one work forward)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub from: String,
    pub to: String,
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkContext {
    pub work_key: String,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_success_at: i64,
    #[serde(default)]
    pub last_account: String,
    #[serde(default)]
    pub last_progress_summary: String,
    #[serde(default)]
    pub open_files: Vec<String>,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub handoffs: Vec<Handoff>,
}

impl WorkContext {
    pub fn merge(&mut self, patch: WorkContextPatch, now: i64, account: Option<&str>) {
        if let Some(summary) = patch.last_progress_summary {
            if !summary.trim().is_empty() {
                self.last_progress_summary = summary;
            }
        }
        if let Some(thread) = patch.thread_id {
            if !thread.trim().is_empty() {
                self.thread_id = thread;
            }
        }
        if let Some(files) = patch.open_files {
            for file in files {
                if file.trim().is_empty() {
                    continue;
                }
                if !self.open_files.iter().any(|existing| existing == &file) {
                    self.open_files.push(file);
                }
            }
            // Keep the most recent tail: contexts travel with the work, not as a file dump.
            let overflow = self.open_files.len().saturating_sub(64);
            if overflow > 0 {
                self.open_files.drain(0..overflow);
            }
        }
        if let Some(account_name) = account {
            if !account_name.trim().is_empty() {
                self.last_account = account_name.to_string();
            }
        }
        if let Some(at) = patch.last_success_at {
            self.last_success_at = at;
        }
        if let Some(handoff) = patch.handoff {
            self.handoffs.push(Handoff {
                from: handoff.from,
                to: handoff.to,
                at: handoff.at,
                note: handoff.note,
            });
            let overflow = self.handoffs.len().saturating_sub(32);
            if overflow > 0 {
                self.handoffs.drain(0..overflow);
            }
        }
        self.updated_at = now;
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkContextPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_progress_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Handoff>,
}

#[derive(Debug, Default)]
pub struct ContextStore {
    entries: HashMap<String, WorkContext>,
}

impl ContextStore {
    pub fn put(&mut self, context: WorkContext) {
        self.entries.insert(context.work_key.clone(), context);
    }

    pub fn get(&self, key: &str) -> Option<&WorkContext> {
        self.entries.get(key)
    }

    pub fn remove(&mut self, key: &str) -> bool {
        self.entries.remove(key).is_some()
    }

    pub fn list(&self) -> Vec<&WorkContext> {
        let mut all: Vec<&WorkContext> = self.entries.values().collect();
        all.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.work_key.cmp(&b.work_key)));
        all
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn sticky_active_wins_when_available() {
        let mut state = AccountsState::default();
        state.active = Some("b".into());
        let selection = resolve_selection(&state, &names(&["a", "b"]), 1_000);
        assert_eq!(selection.account.as_deref(), Some("b"));
        assert_eq!(selection.reason, SelectionReason::Active);
    }

    #[test]
    fn cooling_active_rotates_forward() {
        let mut state = AccountsState::default();
        state.active = Some("a".into());
        state.accounts.insert(
            "a".into(),
            AccountRecord {
                cooldown_until: Some(5_000),
                consecutive_failures: 1,
                ..Default::default()
            },
        );
        let selection = resolve_selection(&state, &names(&["a", "b"]), 1_000);
        assert_eq!(selection.account.as_deref(), Some("b"));
        assert_eq!(selection.reason, SelectionReason::Rotated);
    }

    #[test]
    fn all_cooling_reports_earliest_ready() {
        let mut state = AccountsState::default();
        for (name, until) in [("a", 9_000), ("b", 4_000)] {
            state.accounts.insert(
                name.into(),
                AccountRecord {
                    cooldown_until: Some(until),
                    consecutive_failures: 1,
                    ..Default::default()
                },
            );
        }
        let selection = resolve_selection(&state, &names(&["a", "b"]), 1_000);
        assert!(selection.account.is_none());
        assert_eq!(selection.reason, SelectionReason::AllCooling);
        assert_eq!(selection.earliest_ready_at, Some(4_000));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let first = compute_cooldown(FailureSignal::QuotaExceeded, 1, None, 0);
        let second = compute_cooldown(FailureSignal::QuotaExceeded, 2, None, 0);
        assert_eq!(first.cooldown_until, COOLDOWN_QUOTA_BASE_MS);
        assert_eq!(second.cooldown_until, COOLDOWN_QUOTA_BASE_MS * 2);
        let capped = compute_cooldown(FailureSignal::QuotaExceeded, 40, None, 0);
        assert_eq!(capped.cooldown_until, COOLDOWN_QUOTA_CAP_MS);
        assert_eq!(capped.cooldown_source, CooldownSource::Backoff);
    }

    #[test]
    fn retry_after_wins_and_is_clamped() {
        let hinted = compute_cooldown(FailureSignal::QuotaExceeded, 3, Some(120_000), 1_000);
        assert_eq!(hinted.cooldown_until, 121_000);
        assert_eq!(hinted.cooldown_source, CooldownSource::RetryAfter);
        let clamped = compute_cooldown(FailureSignal::RateLimited, 1, Some(99_999_999), 0);
        assert_eq!(clamped.cooldown_until, COOLDOWN_RATE_CAP_MS);
    }

    #[test]
    fn iso_millis_matches_epoch() {
        assert_eq!(iso_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_millis(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
    }

    #[test]
    fn work_context_merges_files_and_handoffs() {
        let mut ctx = WorkContext {
            work_key: "proj".into(),
            ..Default::default()
        };
        ctx.merge(
            WorkContextPatch {
                open_files: Some(vec!["a.ts".into(), "b.ts".into()]),
                last_progress_summary: Some("step 1".into()),
                ..Default::default()
            },
            10,
            Some("acct1"),
        );
        ctx.merge(
            WorkContextPatch {
                open_files: Some(vec!["b.ts".into(), "c.ts".into()]),
                handoff: Some(Handoff {
                    from: "acct1".into(),
                    to: "acct2".into(),
                    at: 20,
                    note: None,
                }),
                ..Default::default()
            },
            20,
            Some("acct2"),
        );
        assert_eq!(ctx.open_files, vec!["a.ts", "b.ts", "c.ts"]);
        assert_eq!(ctx.last_progress_summary, "step 1");
        assert_eq!(ctx.last_account, "acct2");
        assert_eq!(ctx.handoffs.len(), 1);
        assert_eq!(ctx.updated_at, 20);
    }
}
