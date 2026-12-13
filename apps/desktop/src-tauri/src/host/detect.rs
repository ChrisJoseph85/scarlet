//! Detect installed AI CLIs (Claude Code, Codex, Gemini, OpenCode) and whether they look
//! logged in (port of apps/agent/src/detect.ts). An inconclusive Google sign-in
//! stays unknown until the host can open an authenticated session.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use super::runner_gemini::{agy_log_shows_authenticated, agy_log_shows_network_error, gemini_auth_gate, is_network_error, LogSnapshot};
use super::spawn::{exec_capture, resolve_cli, ExecResult};
use super::types::AgentAvailability;
use crate::util::env_get;

/// Process/file access used by detection; swapped out in tests.
pub trait DetectIo: Send + Sync {
    fn exec(&self, file: &str, args: &[&str]) -> impl Future<Output = ExecResult> + Send;
    fn find(&self, name: &str) -> impl Future<Output = Option<String>> + Send;
    fn exists(&self, p: &Path) -> bool {
        p.exists()
    }
    fn read(&self, p: &Path) -> Option<String> {
        std::fs::read_to_string(p).ok()
    }
}

pub struct RealIo {
    pub env: HashMap<String, String>,
}

impl DetectIo for RealIo {
    async fn exec(&self, file: &str, args: &[&str]) -> ExecResult {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        exec_capture(file, &args, &self.env, Duration::from_secs(15)).await
    }
    async fn find(&self, name: &str) -> Option<String> {
        // The copy a run would start, so an assistant shown as ready is one Scarlet can launch.
        resolve_cli(name, &self.env).ok()
    }
}

pub struct DetectOptions<'a> {
    pub env: &'a HashMap<String, String>,
    pub home: PathBuf,
    /// Model override per agent (from config).
    pub models: &'a HashMap<String, String>,
}

fn parse_version(s: &str) -> Option<String> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(\d+\.\d+\.\d+(?:[-+.][\w.]+)?)").unwrap());
    RE.captures(s).map(|c| c[1].to_string())
}

fn env_truthy(env: &HashMap<String, String>, key: &str) -> bool {
    env_get(env, key).map(|v| !v.is_empty()).unwrap_or(false)
}

/// Whether any API-key variable for `agent` is set to a non-empty value in `env`.
pub fn has_api_key(agent: &str, env: &HashMap<String, String>) -> bool {
    api_key_vars(agent).iter().any(|k| env_truthy(env, k))
}

pub const SUBSCRIPTION: &str = "subscription";
pub const API_KEY: &str = "api_key";

/// CLI executable name on PATH for each agent id.
pub fn cli_binary(agent: &str) -> &str {
    if agent == "gemini" { "agy" } else { agent }
}

/// Env vars that make a CLI bill an API key instead of the signed-in subscription.
pub fn api_key_vars(agent: &str) -> &'static [&'static str] {
    match agent {
        "claude" => &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
        "codex" => &["OPENAI_API_KEY", "CODEX_API_KEY"],
        "gemini" => &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        _ => &[],
    }
}

pub(super) fn strip_vars(env: &HashMap<String, String>, vars: &[&str]) -> HashMap<String, String> {
    let mut out = env.clone();
    crate::util::env_remove_ci(&mut out, vars);
    out
}

/// The env a runner should use: when the CLI is signed in with a subscription,
/// drop API-key variables so a stray key in the environment can't silently
/// switch the run to pay-per-token billing.
pub fn runner_env(agent: &str, agents: &[AgentAvailability], env: &HashMap<String, String>) -> HashMap<String, String> {
    let on_subscription = agents.iter().any(|a| a.id == agent && a.auth.as_deref() == Some(SUBSCRIPTION));
    if on_subscription {
        strip_vars(env, api_key_vars(agent))
    } else {
        env.clone()
    }
}

/// Where the CLI is, or the entry for one that isn't installed.
async fn installed<I: DetectIo>(io: &I, id: &str) -> Result<String, Box<AgentAvailability>> {
    let Some(path) = io.find(cli_binary(id)).await else {
        return Err(Box::new(AgentAvailability { id: id.into(), installed: false, ..Default::default() }));
    };
    Ok(path)
}

async fn cli_version<I: DetectIo>(io: &I, path: &str) -> Option<String> {
    let v = io.exec(path, &["--version"]).await;
    parse_version(&format!("{}{}", v.stdout, v.stderr))
}

pub async fn detect_claude<I: DetectIo>(io: &I, o: &DetectOptions<'_>) -> AgentAvailability {
    let path = match installed(io, "claude").await {
        Ok(found) => found,
        Err(missing) => return *missing,
    };
    let mut logged_in: Option<bool> = None;
    let mut auth: Option<String> = None;
    let mut plan: Option<String> = None;
    // Preferred: `claude auth status` prints JSON (exit 1 when signed out). The
    // probe runs without API-key vars so it reports the subscription login.
    let (version, st) = tokio::join!(cli_version(io, &path), io.exec(&path, &["auth", "status"]));
    match serde_json::from_str::<Value>(st.stdout.trim()) {
        Ok(j) => {
            if let Some(b) = j.get("loggedIn").and_then(Value::as_bool) {
                logged_in = Some(b);
            }
            match j.get("authMethod").and_then(Value::as_str) {
                None | Some("none") => {}
                Some("claude.ai") | Some("oauth_token") => auth = Some(SUBSCRIPTION.into()),
                Some(_) => auth = Some(API_KEY.into()),
            }
            plan = j.get("subscriptionType").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        }
        Err(_) => {
            let out = format!("{}\n{}", st.stdout, st.stderr).to_lowercase();
            let signed_out = ["not logged in", "not signed in", "not authenticated", "unauthenticated", "run /login"]
                .iter()
                .any(|needle| out.contains(needle));
            if signed_out {
                logged_in = Some(false);
            } else if st.code == Some(0) && out.contains("logged in") {
                logged_in = Some(true);
            }
        }
    }
    if logged_in.is_none() {
        if io.exists(&o.home.join(".claude").join(".credentials.json")) {
            logged_in = Some(true);
            auth = Some(SUBSCRIPTION.into());
        } else if let Some(txt) = io.read(&o.home.join(".claude.json")) {
            if let Ok(j) = serde_json::from_str::<Value>(&txt) {
                let acct = j.get("oauthAccount");
                if matches!(acct, Some(v) if !v.is_null() && v != &Value::Bool(false)) {
                    logged_in = Some(true);
                    auth = Some(SUBSCRIPTION.into());
                }
            }
        }
    }
    if logged_in != Some(true) {
        if env_truthy(o.env, "CLAUDE_CODE_OAUTH_TOKEN") {
            logged_in = Some(true);
            auth = Some(SUBSCRIPTION.into());
        } else if (logged_in.is_some() || st.code.is_some()) && has_api_key("claude", o.env) {
            logged_in = Some(true);
            auth = Some(API_KEY.into());
        }
    }
    AgentAvailability {
        id: "claude".into(),
        installed: true,
        version,
        // A timeout or interrupted process said nothing about the existing session. A completed legacy
        // check with no sign-in evidence still needs to offer Sign in.
        logged_in: logged_in.or_else(|| st.code.map(|_| false)),
        auth,
        plan,
        ..Default::default()
    }
}

/// An interrupted check cannot silently switch a subscription to per-token billing. Without an existing
/// subscription, use the usual key fallback or offer Sign in. The runtime restores a prior login after checking
/// any new sign-in attempt against the fresh results.
pub(super) fn resolve_interrupted_claude(found: &mut [AgentAvailability], env: &HashMap<String, String>, previous: &[AgentAvailability]) {
    let Some(claude) = found.iter_mut().find(|a| a.id == "claude" && a.installed && a.logged_in.is_none()) else { return };
    if previous.iter().any(|a| a.id == "claude" && a.logged_in == Some(true) && a.auth.as_deref() == Some(SUBSCRIPTION)) {
        return;
    }
    let keyed = has_api_key("claude", env);
    claude.logged_in = Some(keyed);
    claude.auth = keyed.then(|| API_KEY.into());
}

pub async fn detect_codex<I: DetectIo>(io: &I, o: &DetectOptions<'_>) -> AgentAvailability {
    let path = match installed(io, "codex").await {
        Ok(found) => found,
        Err(missing) => return *missing,
    };
    let mut logged_in: Option<bool> = None;
    let mut auth: Option<String> = None;
    // `codex login status`: "Logged in using ChatGPT" / "Logged in using an API key ..." / "Not logged in" (exit 1).
    let (version, st) = tokio::join!(cli_version(io, &path), io.exec(&path, &["login", "status"]));
    let out = format!("{}\n{}", st.stdout, st.stderr).to_lowercase();
    if out.contains("not logged in") {
        logged_in = Some(false);
    } else if out.contains("logged in") {
        logged_in = Some(true);
        if out.contains("chatgpt") {
            auth = Some(SUBSCRIPTION.into());
        } else if out.contains("api key") {
            auth = Some(API_KEY.into());
        }
    }
    if logged_in.is_none() {
        // Older CLIs: read auth.json (ChatGPT login stores `tokens`, key login stores `OPENAI_API_KEY`).
        let codex_home = env_get(o.env, "CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| o.home.join(".codex"));
        if let Some(j) = io.read(&codex_home.join("auth.json")).and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            if j.get("tokens").map(|t| !t.is_null()).unwrap_or(false) {
                logged_in = Some(true);
                auth = Some(SUBSCRIPTION.into());
            } else if j.get("OPENAI_API_KEY").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false) {
                logged_in = Some(true);
                auth = Some(API_KEY.into());
            }
        }
    }
    if logged_in != Some(true) && has_api_key("codex", o.env) {
        logged_in = Some(true);
        auth = Some(API_KEY.into());
    }
    AgentAvailability {
        id: "codex".into(),
        installed: true,
        version,
        logged_in: Some(logged_in.unwrap_or(false)),
        auth,
        ..Default::default()
    }
}

pub async fn detect_gemini<I: DetectIo>(io: &I, o: &DetectOptions<'_>) -> AgentAvailability {
    let path = match installed(io, "gemini").await {
        Ok(found) => found,
        Err(missing) => return *missing,
    };
    let mut logged_in: Option<bool> = None;
    let mut auth: Option<String> = None;
    // `agy models` runs without API-key vars, so a successful list reflects a signed-in Google account / ADC session.
    // Serialize against other `agy` auth calls so concurrent runs don't race on macOS Keychain writes, and inspect
    // fresh `~/.gemini/antigravity-cli/log/` output so an offline network error isn't mistaken for a sign-out.
    let gemini_home = env_get(o.env, "HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| env_get(o.env, "USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| o.home.clone())
        .join(".gemini");
    let models_probe = async {
        let _gate = gemini_auth_gate().lock_owned().await;
        let logs_before = LogSnapshot::capture(Some(&gemini_home));
        let st = io.exec(&path, &["models"]).await;
        let log_offline = agy_log_shows_network_error(Some(&gemini_home), &logs_before);
        let log_authed = agy_log_shows_authenticated(Some(&gemini_home), &logs_before);
        (st, log_offline, log_authed)
    };
    let (version, (st, log_offline, log_authed)) = tokio::join!(cli_version(io, &path), models_probe);
    let timed_out = st.timed_out || (st.code.is_none() && st.stderr.trim().eq_ignore_ascii_case("timed out"));
    let out = format!("{}\n{}", st.stdout, st.stderr).to_lowercase();
    let auth_prompt = ["not logged in", "authentication required", "unauthenticated", "not authenticated", "sign in", "please login", "run agy"]
        .iter()
        .any(|needle| out.contains(needle));
    // A clean exit can print a browser link or a code prompt instead of a model list.
    // Leave unfamiliar output to the authenticated session used for catalog discovery.
    static MODEL_ID: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)^[a-z0-9][a-z0-9._:/@+\[\]-]*$").unwrap());
    let offline = log_offline || is_network_error(&out);
    let output = st.stdout.trim();
    let listed = st.code == Some(0) && !output.is_empty() && output.lines().all(|line| {
        let id = line.trim();
        !id.contains("://") && MODEL_ID.is_match(id)
    });
    if !auth_prompt && ((listed && !offline) || (log_authed && (st.code == Some(0) || timed_out || offline))) {
        logged_in = Some(true);
        auth = Some(SUBSCRIPTION.into());
    } else if has_api_key("gemini", o.env) {
        logged_in = Some(true);
        auth = Some(API_KEY.into());
    } else if !offline && (auth_prompt || (!timed_out && (st.code != Some(0) || output.is_empty()))) {
        logged_in = Some(false);
    }
    // Unknown keeps catalog retries alive. A refresh can retain a previously verified
    // account while offline, but a network failure cannot establish a new one.
    AgentAvailability {
        id: "gemini".into(),
        installed: true,
        version,
        logged_in,
        auth,
        ..Default::default()
    }
}

/// An ACP catalog confirms availability. OpenCode offers some models without an account.
async fn detect_opencode<I: DetectIo>(io: &I, o: &DetectOptions<'_>) -> AgentAvailability {
    if super::providers::opencode_disabled(o.env) {
        // Keep its row in Settings without launching the CLI or restoring a previous sign-in.
        return AgentAvailability { id: "opencode".into(), logged_in: Some(false), ..Default::default() };
    }
    let path = match installed(io, "opencode").await {
        Ok(path) => path,
        Err(missing) => return *missing,
    };
    AgentAvailability { id: "opencode".into(), installed: true, version: cli_version(io, &path).await, ..Default::default() }
}

/// Detect all CLI harnesses in parallel.
pub async fn detect_with<I: DetectIo>(io: &I, o: &DetectOptions<'_>) -> Vec<AgentAvailability> {
    let (c, x, g, oc) = tokio::join!(detect_claude(io, o), detect_codex(io, o), detect_gemini(io, o), detect_opencode(io, o));
    [c, x, g, oc]
        .into_iter()
        .map(|mut a| {
            if let Some(m) = o.models.get(&a.id) {
                a.model = Some(m.clone());
            }
            a
        })
        .collect()
}

/// Detect with the real environment (augmented PATH) and home directory.
pub async fn detect(env: &HashMap<String, String>, home: &Path, models: &HashMap<String, String>) -> Vec<AgentAvailability> {
    // Probe the CLIs without API-key vars so their status reflects the subscription sign-in.
    let mut keys: Vec<&str> = api_key_vars("claude").to_vec();
    keys.extend_from_slice(api_key_vars("codex"));
    keys.extend_from_slice(api_key_vars("gemini"));
    let io = RealIo { env: strip_vars(env, &keys) };
    detect_with(&io, &DetectOptions { env, home: home.to_path_buf(), models }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeIo;
    impl DetectIo for FakeIo {
        async fn exec(&self, file: &str, args: &[&str]) -> ExecResult {
            if file.ends_with("claude") && args[0] == "--version" {
                return ExecResult { code: Some(0), stdout: "2.1.312 (Claude Code)\n".into(), stderr: String::new(), timed_out: false };
            }
            if file.ends_with("claude") && args[0] == "auth" {
                return ExecResult { code: Some(0), stdout: r#"{"loggedIn":false}"#.into(), stderr: String::new(), timed_out: false };
            }
            if file.ends_with("codex.cmd") {
                return ExecResult { code: Some(0), stdout: "codex-cli 0.50.0\n".into(), stderr: String::new(), timed_out: false };
            }
            ExecResult { code: Some(1), stdout: String::new(), stderr: String::new(), timed_out: false }
        }
        async fn find(&self, name: &str) -> Option<String> {
            match name {
                "claude" => Some("/bin/claude".into()),
                "codex" => Some("C:\\npm\\codex.cmd".into()),
                _ => None,
            }
        }
        fn exists(&self, _p: &Path) -> bool {
            false
        }
        fn read(&self, _p: &Path) -> Option<String> {
            None
        }
    }

    #[tokio::test]
    async fn uses_heuristics_with_fake_find_exec() {
        let mut env = HashMap::new();
        env.insert("OPENAI_API_KEY".to_string(), "sk-x".to_string());
        let mut models = HashMap::new();
        models.insert("claude".to_string(), "sonnet".to_string());
        let agents = detect_with(&FakeIo, &DetectOptions { env: &env, home: PathBuf::from("/nonexistent-home"), models: &models }).await;
        assert_eq!(agents.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["claude", "codex", "gemini", "opencode"]);
        assert!(agents[0].installed);
        assert_eq!(agents[0].version.as_deref(), Some("2.1.312"));
        assert_eq!(agents[0].logged_in, Some(false));
        assert_eq!(agents[0].model.as_deref(), Some("sonnet"));
        assert!(agents[1].installed);
        assert_eq!(agents[1].version.as_deref(), Some("0.50.0"));
        assert_eq!(agents[1].logged_in, Some(true));
        assert!(!agents[2].installed);
        assert_eq!(agents[2].models, None);
    }

    #[tokio::test]
    async fn returns_one_entry_per_agent_using_the_real_path() {
        let env = crate::util::child_env(&crate::util::home_dir());
        let agents = detect(&env, &crate::util::home_dir(), &HashMap::new()).await;
        assert_eq!(agents.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["claude", "codex", "gemini", "opencode"]);
        for a in &agents {
            assert!(a.models.is_none(), "model discovery runs after CLI detection");
        }
        // claude is installed on this machine; the other two may not be.
        if agents[0].installed {
            assert!(agents[0].version.as_deref().map(|v| v.split('.').count() >= 3).unwrap_or(false));
            assert!(agents[0].logged_in.is_some());
        }
    }

    /// Scripted CLI outputs for the auth-status probes.
    struct ScriptIo {
        claude_status: (i32, &'static str),
        codex_status: (i32, &'static str),
        gemini_models: (i32, &'static str),
    }
    impl DetectIo for ScriptIo {
        async fn exec(&self, file: &str, args: &[&str]) -> ExecResult {
            let (code, out) = match (file, args) {
                (_, ["--version"]) => (0, "1.2.3"),
                ("claude", ["auth", "status"]) => self.claude_status,
                ("codex", ["login", "status"]) => self.codex_status,
                ("agy", ["models"]) => self.gemini_models,
                _ => (1, ""),
            };
            ExecResult { code: Some(code), stdout: out.into(), stderr: String::new(), timed_out: false }
        }
        async fn find(&self, name: &str) -> Option<String> {
            Some(name.to_string())
        }
        fn exists(&self, _p: &Path) -> bool {
            false
        }
        fn read(&self, _p: &Path) -> Option<String> {
            None
        }
    }

    #[tokio::test]
    async fn reads_subscription_sign_in_and_signed_out_exit_codes() {
        let env = HashMap::new();
        let models = HashMap::new();
        let o = DetectOptions { env: &env, home: PathBuf::from("/nonexistent-home"), models: &models };
        let io = ScriptIo {
            claude_status: (0, r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}"#),
            codex_status: (0, "Logged in using ChatGPT\n"),
            gemini_models: (0, "gemini-3.1-pro\ngemini-3-flash\n"),
        };
        let c = detect_claude(&io, &o).await;
        assert_eq!((c.logged_in, c.auth.as_deref(), c.plan.as_deref()), (Some(true), Some(SUBSCRIPTION), Some("max")));
        let x = detect_codex(&io, &o).await;
        assert_eq!((x.logged_in, x.auth.as_deref()), (Some(true), Some(SUBSCRIPTION)));
        let g = detect_gemini(&io, &o).await;
        assert_eq!((g.logged_in, g.auth.as_deref()), (Some(true), Some(SUBSCRIPTION)));

        // Signed out: claude prints JSON but exits 1; codex prints "Not logged in"; agy prompts to sign in.
        let io = ScriptIo {
            claude_status: (1, r#"{"loggedIn":false,"authMethod":"none"}"#),
            codex_status: (1, "Not logged in\n"),
            gemini_models: (1, "Authentication required. Run agy login.\n"),
        };
        assert_eq!(detect_claude(&io, &o).await.logged_in, Some(false));
        assert_eq!(detect_codex(&io, &o).await.logged_in, Some(false));
        assert_eq!(detect_gemini(&io, &o).await.logged_in, Some(false));

        // Signed out but an API key is in the environment.
        let mut env = HashMap::new();
        env.insert("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string());
        env.insert("GEMINI_API_KEY".to_string(), "AIza-test".to_string());
        let o = DetectOptions { env: &env, home: PathBuf::from("/nonexistent-home"), models: &models };
        let c = detect_claude(&io, &o).await;
        assert_eq!((c.logged_in, c.auth.as_deref()), (Some(true), Some(API_KEY)));
        let g = detect_gemini(&io, &o).await;
        assert_eq!((g.logged_in, g.auth.as_deref()), (Some(true), Some(API_KEY)));
    }

    #[tokio::test]
    async fn browser_sign_in_takes_priority_without_removing_the_editors_keys() {
        let env = HashMap::from([
            ("ANTHROPIC_API_KEY".into(), "test-claude".into()),
            ("OPENAI_API_KEY".into(), "test-openai".into()),
        ]);
        let models = HashMap::new();
        let o = DetectOptions { env: &env, home: PathBuf::from("/nonexistent-home"), models: &models };
        let mut io = ScriptIo {
            claude_status: (1, r#"{"loggedIn":false}"#),
            codex_status: (1, "Not logged in"),
            gemini_models: (1, ""),
        };
        for agent in [detect_claude(&io, &o).await, detect_codex(&io, &o).await] {
            assert_eq!(agent.auth.as_deref(), Some(API_KEY));
            assert_eq!(runner_env(&agent.id, std::slice::from_ref(&agent), &env), env);
        }
        io.claude_status = (0, r#"{"loggedIn":true,"authMethod":"claude.ai"}"#);
        io.codex_status = (0, "Logged in using ChatGPT");
        for agent in [detect_claude(&io, &o).await, detect_codex(&io, &o).await] {
            assert_eq!(agent.auth.as_deref(), Some(SUBSCRIPTION));
            let run = runner_env(&agent.id, std::slice::from_ref(&agent), &env);
            assert!(!has_api_key(&agent.id, &run));
            assert!(has_api_key(&agent.id, &env));
        }
    }

    #[test]
    fn runner_env_drops_api_keys_only_on_subscription() {
        let mut env = HashMap::new();
        env.insert("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string());
        env.insert("OPENAI_API_KEY".to_string(), "sk-oai".to_string());
        env.insert("GEMINI_API_KEY".to_string(), "AIza-gem".to_string());
        env.insert("GOOGLE_API_KEY".to_string(), "AIza-goog".to_string());
        env.insert("PATH".to_string(), "/bin".to_string());
        let agents = vec![
            AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), auth: Some(SUBSCRIPTION.into()), ..Default::default() },
            AgentAvailability { id: "codex".into(), installed: true, logged_in: Some(true), auth: Some(API_KEY.into()), ..Default::default() },
            AgentAvailability { id: "gemini".into(), installed: true, logged_in: Some(true), auth: Some(SUBSCRIPTION.into()), ..Default::default() },
        ];
        let claude = runner_env("claude", &agents, &env);
        assert!(!claude.contains_key("ANTHROPIC_API_KEY"));
        assert!(claude.contains_key("OPENAI_API_KEY") && claude.contains_key("PATH"));
        assert_eq!(runner_env("codex", &agents, &env), env);
        let gemini = runner_env("gemini", &agents, &env);
        assert!(!gemini.contains_key("GEMINI_API_KEY") && !gemini.contains_key("GOOGLE_API_KEY"));
        assert!(gemini.contains_key("PATH"));
    }

    /// CLIs from before the status commands could be trusted: the sign-in is read from files and the environment.
    struct FilesIo {
        /// What `claude auth status` and `codex login status` print, and their exit code.
        status: (i32, &'static str),
        files: Vec<(PathBuf, &'static str)>,
    }
    impl DetectIo for FilesIo {
        async fn exec(&self, _file: &str, args: &[&str]) -> ExecResult {
            let (code, out) = if args == ["--version"] { (0, "v9.8.7-beta.1\n") } else { self.status };
            ExecResult { code: Some(code), stdout: out.into(), stderr: String::new(), timed_out: false }
        }
        async fn find(&self, name: &str) -> Option<String> {
            Some(name.to_string())
        }
        fn exists(&self, p: &Path) -> bool {
            self.files.iter().any(|(file, _)| file == p)
        }
        fn read(&self, p: &Path) -> Option<String> {
            self.files.iter().find(|(file, _)| file == p).map(|(_, text)| text.to_string())
        }
    }

    fn sign_in(a: &AgentAvailability) -> (Option<bool>, Option<&str>) {
        (a.logged_in, a.auth.as_deref())
    }

    #[tokio::test]
    async fn falls_back_to_claudes_files_and_environment_when_its_status_says_nothing() {
        let home = PathBuf::from("/home/editor");
        let models = HashMap::new();
        let none = HashMap::new();
        let unknown = (1, "error: unknown command 'auth'");
        let with = |status, files: Vec<(PathBuf, &'static str)>| FilesIo { status, files };
        let o = DetectOptions { env: &none, home: home.clone(), models: &models };

        // The credentials file of a subscription sign-in.
        let claude = detect_claude(&with(unknown, vec![(home.join(".claude").join(".credentials.json"), "{}")]), &o).await;
        assert_eq!(sign_in(&claude), (Some(true), Some(SUBSCRIPTION)));
        assert_eq!(claude.version.as_deref(), Some("9.8.7-beta.1"));
        // An account in ~/.claude.json. An empty one is no sign-in, and neither is a file that isn't JSON.
        let account = detect_claude(&with(unknown, vec![(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"e@example.com"}}"#)]), &o).await;
        assert_eq!(sign_in(&account), (Some(true), Some(SUBSCRIPTION)));
        for text in [r#"{"oauthAccount":null}"#, r#"{"oauthAccount":false}"#, "{}", "not json"] {
            let nothing = detect_claude(&with(unknown, vec![(home.join(".claude.json"), text)]), &o).await;
            // Without a positive status, credential file, or environment key, treat Claude as signed out so Settings offers sign-in.
            assert_eq!(sign_in(&nothing), (Some(false), None), "{text}");
        }
        // Plain-text "Not logged in" wins over stale credential files.
        let plain_out = detect_claude(&with((1, "Not logged in · Please run /login"), vec![(home.join(".claude").join(".credentials.json"), "{}")]), &o).await;
        assert_eq!(sign_in(&plain_out), (Some(false), None));
        // An older CLI that answers in words.
        assert_eq!(sign_in(&detect_claude(&with((0, "Logged in as e@example.com"), vec![]), &o).await), (Some(true), None));

        // Signed out by its own account, with a token or a key in the environment: the token is a subscription.
        let signed_out = (1, r#"{"loggedIn":false,"authMethod":"none"}"#);
        let token = HashMap::from([("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "tok".to_string()), ("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string())]);
        let o = DetectOptions { env: &token, home: home.clone(), models: &models };
        assert_eq!(sign_in(&detect_claude(&with(signed_out, vec![]), &o).await), (Some(true), Some(SUBSCRIPTION)));
        let auth_token = HashMap::from([("ANTHROPIC_AUTH_TOKEN".to_string(), "tok".to_string())]);
        let o = DetectOptions { env: &auth_token, home: home.clone(), models: &models };
        assert_eq!(sign_in(&detect_claude(&with(signed_out, vec![]), &o).await), (Some(true), Some(API_KEY)));
        // A variable set to nothing is not a key.
        let empty = HashMap::from([("ANTHROPIC_API_KEY".to_string(), String::new())]);
        let o = DetectOptions { env: &empty, home: home.clone(), models: &models };
        assert_eq!(sign_in(&detect_claude(&with(signed_out, vec![]), &o).await), (Some(false), None));
        // Signed in with a key the CLI itself reports.
        let o = DetectOptions { env: &none, home, models: &models };
        let keyed = detect_claude(&with((0, r#"{"loggedIn":true,"authMethod":"api_key","subscriptionType":""}"#), vec![]), &o).await;
        assert_eq!((sign_in(&keyed), keyed.plan.as_deref()), ((Some(true), Some(API_KEY)), None));
    }

    #[tokio::test]
    async fn falls_back_to_codexs_auth_file_and_environment_when_its_status_says_nothing() {
        let home = PathBuf::from("/home/editor");
        let models = HashMap::new();
        let none = HashMap::new();
        let unknown = (2, "error: unrecognized subcommand 'status'");
        let with = |files: Vec<(PathBuf, &'static str)>| FilesIo { status: unknown, files };
        let o = DetectOptions { env: &none, home: home.clone(), models: &models };
        let auth = home.join(".codex").join("auth.json");

        assert_eq!(sign_in(&detect_codex(&with(vec![(auth.clone(), r#"{"tokens":{"id_token":"x"}}"#)]), &o).await), (Some(true), Some(SUBSCRIPTION)));
        assert_eq!(sign_in(&detect_codex(&with(vec![(auth.clone(), r#"{"tokens":null,"OPENAI_API_KEY":"sk-x"}"#)]), &o).await), (Some(true), Some(API_KEY)));
        // No tokens, an empty key, a broken file or no file: signed out.
        for text in [r#"{"tokens":null,"OPENAI_API_KEY":""}"#, "{}", "not json"] {
            assert_eq!(sign_in(&detect_codex(&with(vec![(auth.clone(), text)]), &o).await), (Some(false), None), "{text}");
        }
        assert_eq!(sign_in(&detect_codex(&with(vec![]), &o).await), (Some(false), None));

        // CODEX_HOME moves the file, and the default place is then not read.
        let moved = HashMap::from([("CODEX_HOME".to_string(), "/srv/codex".to_string())]);
        let o = DetectOptions { env: &moved, home: home.clone(), models: &models };
        assert_eq!(sign_in(&detect_codex(&with(vec![(PathBuf::from("/srv/codex").join("auth.json"), r#"{"tokens":{}}"#)]), &o).await), (Some(true), Some(SUBSCRIPTION)));
        assert_eq!(sign_in(&detect_codex(&with(vec![(auth, r#"{"tokens":{}}"#)]), &o).await), (Some(false), None));
        // A key in the environment signs in a CLI that has no sign-in of its own.
        let key = HashMap::from([("CODEX_API_KEY".to_string(), "sk-x".to_string())]);
        let o = DetectOptions { env: &key, home, models: &models };
        assert_eq!(sign_in(&detect_codex(&with(vec![]), &o).await), (Some(true), Some(API_KEY)));
        // "Logged in using an API key", in the CLI's own words.
        let io = FilesIo { status: (0, "Logged in using an API key - sk-...abc"), files: vec![] };
        assert_eq!(sign_in(&detect_codex(&io, &o).await), (Some(true), Some(API_KEY)));
    }

    #[tokio::test]
    async fn reads_geminis_sign_in_from_agy_models_or_a_key() {
        let home = PathBuf::from("/home/editor");
        let models = HashMap::from([("gemini".to_string(), "gemini-2.5-pro".to_string())]);
        let none = HashMap::new();
        let o = DetectOptions { env: &none, home: home.clone(), models: &models };
        let signed_out = detect_gemini(&FilesIo { status: (0, ""), files: vec![] }, &o).await;
        assert_eq!((signed_out.installed, signed_out.logged_in, signed_out.version.as_deref()), (true, Some(false), Some("9.8.7-beta.1")));
        let signed_in = detect_gemini(&FilesIo { status: (0, "gemini-3.1-pro\ngemini-3-flash\n"), files: vec![] }, &o).await;
        assert_eq!(sign_in(&signed_in), (Some(true), Some(SUBSCRIPTION)));
        for key in ["GEMINI_API_KEY", "GOOGLE_API_KEY"] {
            let env = HashMap::from([(key.to_string(), "k".to_string())]);
            let o = DetectOptions { env: &env, home: home.clone(), models: &models };
            assert_eq!(sign_in(&detect_gemini(&FilesIo { status: (0, ""), files: vec![] }, &o).await), (Some(true), Some(API_KEY)), "{key}");
        }
        // The model chosen in settings is carried on the entry, for every assistant that has one.
        let all = detect_with(&FilesIo { status: (0, ""), files: vec![] }, &o).await;
        assert_eq!(all.iter().map(|a| a.model.as_deref()).collect::<Vec<_>>(), [None, None, Some("gemini-2.5-pro"), None]);
    }

    #[tokio::test]
    async fn a_google_code_prompt_or_link_is_not_a_model_list_even_on_a_clean_exit() {
        let home = tempfile::tempdir().unwrap();
        let o = DetectOptions { env: &HashMap::new(), home: home.path().to_owned(), models: &HashMap::new() };
        for text in ["Paste the authorization code:", "https://example.test/login", "Open this page:\nhttps://example.test/login"] {
            let agent = detect_gemini(&FilesIo { status: (0, text), files: vec![] }, &o).await;
            assert_eq!(sign_in(&agent), (None, None), "{text}");
        }
    }

    #[tokio::test]
    async fn leaves_gemini_unconfirmed_when_offline_and_serializes_with_auth_gate() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        struct OfflineGeminiIo {
            log_dir: PathBuf,
            write_network_log: bool,
            stderr: &'static str,
            started_models: Arc<AtomicBool>,
        }
        impl DetectIo for OfflineGeminiIo {
            async fn exec(&self, _file: &str, args: &[&str]) -> ExecResult {
                if args == ["--version"] {
                    return ExecResult { code: Some(0), stdout: "1.5.24\n".into(), stderr: String::new(), timed_out: false };
                }
                self.started_models.store(true, Ordering::SeqCst);
                if self.write_network_log {
                    std::fs::create_dir_all(&self.log_dir).unwrap();
                    std::fs::write(
                        self.log_dir.join("acp-server-fresh.log"),
                        "W1202 keyring.go:74] keyringAuth: token validation failed due to network error (token may still be valid): Post \"https://oauth2.googleapis.com/token\": dial tcp: lookup oauth2.googleapis.com: no such host\n",
                    )
                    .unwrap();
                }
                ExecResult { code: Some(1), stdout: String::new(), stderr: self.stderr.into(), timed_out: false }
            }
            async fn find(&self, name: &str) -> Option<String> {
                Some(name.to_string())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let log_dir = home.join(".gemini").join("antigravity-cli").join("log");
        let models = HashMap::new();
        let env = HashMap::new();
        let o = DetectOptions { env: &env, home: home.clone(), models: &models };

        // 1. Offline token validation is inconclusive, even if agy asks for sign-in.
        let io = OfflineGeminiIo {
            log_dir: log_dir.clone(),
            write_network_log: true,
            stderr: "Authentication required. Run agy login.\n",
            started_models: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (None, None));

        // 2. A stale pre-existing network log does NOT mask a genuine sign-out when no new network error is logged.
        let io = OfflineGeminiIo {
            log_dir: log_dir.clone(),
            write_network_log: false,
            stderr: "Authentication required. Run agy login.\n",
            started_models: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (Some(false), None));

        // 3. A network error alone doesn't establish a Google account.
        let io = OfflineGeminiIo {
            log_dir: log_dir.clone(),
            write_network_log: false,
            stderr: "dial tcp: lookup oauth2.googleapis.com: no such host\n",
            started_models: Arc::new(AtomicBool::new(false)),
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (None, None));

        // 4. `agy models` waits for the shared Gemini auth gate before running.
        let started = Arc::new(AtomicBool::new(false));
        let gate = gemini_auth_gate().lock_owned().await;
        let home_clone = home.clone();
        let started_clone = started.clone();
        let log_dir_clone = log_dir.clone();
        let handle = tokio::spawn(async move {
            let env = HashMap::new();
            let models = HashMap::new();
            let o = DetectOptions { env: &env, home: home_clone, models: &models };
            let io = OfflineGeminiIo {
                log_dir: log_dir_clone,
                write_network_log: false,
                stderr: "dial tcp: lookup oauth2.googleapis.com: no such host\n",
                started_models: started_clone,
            };
            detect_gemini(&io, &o).await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!started.load(Ordering::SeqCst), "detect_gemini should wait for gemini_auth_gate");
        drop(gate);
        let res = handle.await.unwrap();
        assert!(started.load(Ordering::SeqCst));
        assert_eq!(sign_in(&res), (None, None));
    }

    #[tokio::test]
    async fn does_not_mark_gemini_signed_out_when_startup_probe_times_out() {
        struct TimeoutGeminiIo {
            log_dir: PathBuf,
            write_auth_log: bool,
            result: ExecResult,
        }
        impl DetectIo for TimeoutGeminiIo {
            async fn exec(&self, _file: &str, args: &[&str]) -> ExecResult {
                if args == ["--version"] {
                    return ExecResult { code: Some(0), stdout: "1.5.26\n".into(), stderr: String::new(), timed_out: false };
                }
                if self.write_auth_log {
                    std::fs::create_dir_all(&self.log_dir).unwrap();
                    std::fs::write(
                        self.log_dir.join("cli-fresh.log"),
                        "I1208 09:21:20.423669 220 keyring.go:64] keyringAuth: loaded token, expired=false\nI1208 09:21:20.423777 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)\nI1208 09:21:20.423847 1 server_oauth.go:226] OAuth: authenticated successfully as editor@example.com\n",
                    )
                    .unwrap();
                }
                self.result.clone()
            }
            async fn find(&self, name: &str) -> Option<String> {
                Some(name.to_string())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let log_dir = home.join(".gemini").join("antigravity-cli").join("log");
        let models = HashMap::new();
        let env = HashMap::new();
        let o = DetectOptions { env: &env, home: home.clone(), models: &models };

        // 1. Timeout after keyring/OAuth auth succeeded in a fresh log keeps subscription sign-in.
        let io = TimeoutGeminiIo {
            log_dir: log_dir.clone(),
            write_auth_log: true,
            result: ExecResult { code: None, stdout: String::new(), stderr: "timed out".into(), timed_out: true },
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (Some(true), Some(SUBSCRIPTION)));

        // A formatted list with fresh OAuth confirmation still uses the subscription, even with a stray key.
        std::fs::remove_file(log_dir.join("cli-fresh.log")).unwrap();
        let keyed = HashMap::from([("GOOGLE_API_KEY".into(), "fixture-key".into())]);
        let formatted = TimeoutGeminiIo {
            log_dir: log_dir.clone(),
            write_auth_log: true,
            result: ExecResult { code: Some(0), stdout: "Model A (default)".into(), ..Default::default() },
        };
        assert_eq!(sign_in(&detect_gemini(&formatted, &DetectOptions { env: &keyed, home: home.clone(), models: &models }).await),
            (Some(true), Some(SUBSCRIPTION)));

        // 2. Timeout without a fresh auth log (stale log only) leaves status unknown (None), never signed out.
        let io = TimeoutGeminiIo {
            log_dir: log_dir.clone(),
            write_auth_log: false,
            result: ExecResult { code: None, stdout: String::new(), stderr: "timed out".into(), timed_out: true },
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (None, None));

        // 3. Explicit auth prompt on stderr still reports signed out even if timed_out is set.
        let io = TimeoutGeminiIo {
            log_dir: log_dir.clone(),
            write_auth_log: false,
            result: ExecResult { code: None, stdout: String::new(), stderr: "Authentication required. Run agy login.\n".into(), timed_out: true },
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (Some(false), None));

        // 4. Non-timeout spawn/exec error without an exit code still reports signed out.
        let io = TimeoutGeminiIo {
            log_dir: log_dir.clone(),
            write_auth_log: false,
            result: ExecResult { code: None, stdout: String::new(), stderr: "permission denied".into(), timed_out: false },
        };
        assert_eq!(sign_in(&detect_gemini(&io, &o).await), (Some(false), None));
    }

    #[test]
    fn reads_a_version_wherever_the_cli_prints_it() {
        assert_eq!(parse_version("codex-cli 0.50.0").as_deref(), Some("0.50.0"));
        assert_eq!(parse_version("2.1.312 (Claude Code)").as_deref(), Some("2.1.312"));
        assert_eq!(parse_version("v1.2.3-nightly.20261108+abc").as_deref(), Some("1.2.3-nightly.20261108"));
        assert_eq!(parse_version("command not found"), None);
        assert_eq!(parse_version("version 2.1"), None);
        // Unknown assistants have no key variables, so nothing is stripped from their runs.
        assert!(api_key_vars("other").is_empty());
        assert_eq!(api_key_vars("gemini"), &["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
        let env = HashMap::from([("anthropic_api_key".to_string(), "k".to_string()), ("PATH".to_string(), "/bin".to_string())]);
        assert_eq!(strip_vars(&env, api_key_vars("claude")).keys().collect::<Vec<_>>(), ["PATH"]);
    }
}
