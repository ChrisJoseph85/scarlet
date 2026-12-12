//! Ollama, LM Studio, OpenRouter and a custom endpoint (any server or proxy the editor names that speaks Anthropic's
//! API): model servers the editor's runs reach through Claude Code, pointed at each one's Anthropic-compatible address.
//! Their settings (Settings › Models, kept in `providers.json`), finding them and their models, and the environment a
//! run on one of them gets. OpenCode shares the on/off setting but runs directly.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::types::{AgentAvailability, EXTRA_PROVIDERS};
use super::HostRuntime;
use crate::config::Paths;
use crate::util::{child_env, env_get, env_remove_ci};

pub const OLLAMA_DEFAULT_URL: &str = "http://127.0.0.1:11434";
pub const LMSTUDIO_DEFAULT_URL: &str = "http://127.0.0.1:1234";
/// Claude Code adds `/v1/messages` itself.
pub const OPENROUTER_URL: &str = "https://openrouter.ai/api";
/// Attribution headers sent on OpenRouter requests so OpenRouter can track usage for Scarlet.
const OPENROUTER_REFERER: &str = "https://github.com/Forward-Future/scarlet";
const OPENROUTER_TITLE: &str = "Scarlet";
const OLLAMA_PORT: u16 = 11434;
const LMSTUDIO_PORT: u16 = 1234;

/// Set in the host's environment when the editor turned a provider off in Settings.
const OPENCODE_OFF: &str = "SCARLET_OPENCODE_DISABLED";
const OLLAMA_OFF: &str = "SCARLET_OLLAMA_DISABLED";
const LMSTUDIO_OFF: &str = "SCARLET_LMSTUDIO_DISABLED";
const OPENROUTER_OFF: &str = "SCARLET_OPENROUTER_DISABLED";
const CUSTOM_OFF: &str = "SCARLET_CUSTOM_DISABLED";
/// A custom endpoint's address and key: from Settings, else the editor's own environment. Scarlet's own names, so
/// every CLI's environment leaves them out (`workspace_env`), and the key reaches Claude Code only as a custom
/// endpoint run's token.
const CUSTOM_URL: &str = "SCARLET_CUSTOM_URL";
const CUSTOM_KEY: &str = "SCARLET_CUSTOM_API_KEY";
/// Set when OPENROUTER_API_KEY came from Settings rather than the editor's own environment: only an OpenRouter run
/// gets it then.
const KEY_SAVED: &str = "SCARLET_OPENROUTER_KEY_SAVED";

pub const NO_OPENROUTER_KEY: &str = "Add an OpenRouter key in Settings › Models to use OpenRouter.";
pub const NO_CUSTOM_URL: &str = "Add the custom endpoint's address in Settings › Models to use it.";
const CUSTOM_HTTPS: &str = "Use an https:// address to send a custom endpoint key to another computer.";

/// A Claude Code login or cloud setting that would send a provider's run somewhere else.
const ELSEWHERE: [&str; 6] = [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
];
/// Every model Claude Code might pick for itself, so the whole run stays on the one the editor chose.
const MODEL_VARS: [&str; 6] = [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
];

/// Ollama, LM Studio, OpenRouter or a custom endpoint.
pub fn is_extra_provider(id: &str) -> bool {
    EXTRA_PROVIDERS.contains(&id)
}

/// A server on this computer, sharing its one GPU. A custom endpoint is usually a gateway in front of hosted models, so
/// it takes as many runs as the CLIs.
pub fn is_local(id: &str) -> bool {
    matches!(id, "ollama" | "lmstudio")
}

/// The assistant's name as Settings shows it.
pub fn label(id: &str) -> &str {
    match id {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "gemini" => "Gemini",
        "opencode" => "OpenCode",
        "ollama" => "Ollama",
        "lmstudio" => "LM Studio",
        "openrouter" => "OpenRouter",
        "custom" => "Custom endpoint",
        other => other,
    }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/// What the editor saved in Settings › Models (`providers.json`). The environment fills in what it leaves out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderSettings {
    pub opencode: SwitchSettings,
    pub ollama: LocalSettings,
    pub lmstudio: LocalSettings,
    pub openrouter: KeySettings,
    pub custom: CustomSettings,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SwitchSettings {
    pub disabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct KeySettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

/// The key is never printed.
impl std::fmt::Debug for KeySettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeySettings").field("api_key", &self.api_key.as_ref().map(|_| "[saved]")).field("disabled", &self.disabled).finish()
    }
}

/// A custom endpoint: its address, and a key when it needs one.
#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

/// The key is never printed.
impl std::fmt::Debug for CustomSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CustomSettings")
            .field("url", &self.url)
            .field("api_key", &self.api_key.as_ref().map(|_| "[saved]"))
            .field("disabled", &self.disabled)
            .finish()
    }
}

/// One save at a time, so two quick changes in Settings don't undo each other.
pub static SAVING: StdMutex<()> = StdMutex::new(());

/// What Settings shows. The key itself never leaves this process.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub opencode: SwitchSettings,
    pub ollama: LocalView,
    pub lmstudio: LocalView,
    pub openrouter: KeyView,
    pub custom: CustomView,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalView {
    pub url: Option<String>,
    pub disabled: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyView {
    pub has_key: bool,
    pub key_from_env: bool,
    pub disabled: bool,
}

/// A custom endpoint as Settings shows it: its address (saved, else the environment's) and whether it has a key.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CustomView {
    pub url: Option<String>,
    pub url_from_env: bool,
    pub has_key: bool,
    pub key_from_env: bool,
    pub disabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<&'static str>,
}

/// Whether two addresses are one server. A custom endpoint's key is only for the server it was given for.
fn same_server(a: Option<&str>, b: Option<&str>) -> bool {
    let origin = |url: &str| reqwest::Url::parse(url).ok().map(|url| url.origin());
    a.and_then(origin).is_some_and(|first| b.and_then(origin) == Some(first))
}

/// Resolve both sources before merging them. A key without its own address has no approved destination.
fn custom_endpoint(s: &CustomSettings, env: &HashMap<String, String>) -> (CustomView, Option<String>) {
    let saved_url = s.url.as_deref().and_then(|v| normalize_host(v, 0));
    let env_url = env_get(env, CUSTOM_URL).and_then(|v| normalize_host(v, 0));
    let url = saved_url.as_deref().or(env_url.as_deref());
    let saved_key = s.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
    let env_key = env_get(env, CUSTOM_KEY).map(str::trim).filter(|k| !k.is_empty());
    let own = saved_key.filter(|_| saved_url.is_some());
    let key = own.or_else(|| env_key.filter(|_| same_server(url, env_url.as_deref())));
    let problem = if key.is_some() && !url.is_some_and(can_send_custom_key) {
        Some(CUSTOM_HTTPS)
    } else if key.is_none() && ((saved_key.is_some() && saved_url.is_none()) || (env_key.is_some() && env_url.is_none())) {
        Some("Save the custom endpoint address and key together, or set both in your environment.")
    } else {
        None
    };
    (CustomView {
        url: url.map(str::to_string),
        url_from_env: saved_url.is_none() && env_url.is_some(),
        has_key: key.is_some(),
        key_from_env: own.is_none() && key.is_some(),
        disabled: s.disabled,
        problem,
    }, key.map(str::to_string))
}

/// What Settings shows, from the saved settings and the editor's own environment (`child_env`).
pub fn view(s: &ProviderSettings, env: &HashMap<String, String>) -> SettingsView {
    let saved_key = s.openrouter.api_key.as_deref().is_some_and(|k| !k.trim().is_empty());
    let env_key = env_get(env, "OPENROUTER_API_KEY").is_some_and(|k| !k.trim().is_empty());
    let local = |l: &LocalSettings| LocalView { url: l.url.clone(), disabled: l.disabled };
    SettingsView {
        opencode: s.opencode.clone(),
        ollama: local(&s.ollama),
        lmstudio: local(&s.lmstudio),
        openrouter: KeyView { has_key: saved_key || env_key, key_from_env: !saved_key && env_key, disabled: s.openrouter.disabled },
        custom: custom_endpoint(&s.custom, env).0,
    }
}

/// One field of a save: left as it was, cleared, or set.
#[derive(Debug, Clone, PartialEq)]
pub enum Change<T> {
    Keep,
    Clear,
    Set(T),
}

/// A save from Settings: `{ provider, url?, apiKey?, disabled? }`. A field left out stays as it was; null or empty
/// text clears it.
#[derive(Clone, PartialEq)]
pub struct SettingsPatch {
    pub provider: String,
    pub url: Change<String>,
    pub api_key: Change<String>,
    pub disabled: Option<bool>,
}

impl SettingsPatch {
    /// Read the arguments the window sent, as they came: whether a field is there at all matters.
    pub fn from_args(args: &Value) -> Result<Self, String> {
        let provider = args.get("provider").and_then(Value::as_str).filter(|p| *p == "opencode" || is_extra_provider(p)).ok_or("Unknown provider.")?;
        let text = |key: &str| -> Result<Change<String>, String> {
            match args.get(key) {
                None => Ok(Change::Keep),
                Some(Value::Null) => Ok(Change::Clear),
                Some(Value::String(s)) if s.trim().is_empty() => Ok(Change::Clear),
                Some(Value::String(s)) => Ok(Change::Set(s.trim().to_string())),
                Some(_) => Err(format!("{key} must be text.")),
            }
        };
        let url = match text("url")? {
            Change::Set(raw) => {
                let default_port = match provider {
                    "ollama" => OLLAMA_PORT,
                    "lmstudio" => LMSTUDIO_PORT,
                    _ => 0,
                };
                Change::Set(normalize_host(&raw, default_port).ok_or("Enter an address with http:// or https://, or host:port.")?)
            }
            other => other,
        };
        let api_key = text("apiKey")?;
        let disabled = match args.get("disabled") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err("disabled must be true or false.".into()),
        };
        if matches!(provider, "opencode" | "openrouter") && url != Change::Keep {
            return Err(format!("{}'s address can't be changed.", label(provider)));
        }
        if !matches!(provider, "openrouter" | "custom") && api_key != Change::Keep {
            return Err(format!("{} takes no key.", label(provider)));
        }
        if provider == "custom" && matches!(api_key, Change::Set(_)) {
            // Save the address the editor saw beside the new key, even when it came from the environment.
            let Change::Set(address) = &url else { return Err(NO_CUSTOM_URL.into()) };
            if !can_send_custom_key(address) {
                return Err(CUSTOM_HTTPS.into());
            }
        }
        Ok(SettingsPatch { provider: provider.to_string(), url, api_key, disabled })
    }

    pub fn apply(&self, s: &mut ProviderSettings) {
        fn change(field: &mut Option<String>, c: &Change<String>) {
            match c {
                Change::Keep => {}
                Change::Clear => *field = None,
                Change::Set(v) => *field = Some(v.clone()),
            }
        }
        match self.provider.as_str() {
            "opencode" => {
                if let Some(d) = self.disabled {
                    s.opencode.disabled = d;
                }
            }
            "ollama" | "lmstudio" => {
                let local = if self.provider == "ollama" { &mut s.ollama } else { &mut s.lmstudio };
                change(&mut local.url, &self.url);
                if let Some(d) = self.disabled {
                    local.disabled = d;
                }
            }
            "openrouter" => {
                change(&mut s.openrouter.api_key, &self.api_key);
                if let Some(d) = self.disabled {
                    s.openrouter.disabled = d;
                }
            }
            "custom" => {
                let before = s.custom.url.clone();
                change(&mut s.custom.url, &self.url);
                // Another server never gets the last one's key.
                if !same_server(before.as_deref(), s.custom.url.as_deref()) {
                    s.custom.api_key = None;
                }
                change(&mut s.custom.api_key, &self.api_key);
                if let Some(d) = self.disabled {
                    s.custom.disabled = d;
                }
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Where each one is
// ---------------------------------------------------------------------------

/// A server address as Ollama reads OLLAMA_HOST: `host:port`, a bare host, `0.0.0.0` (which means this computer) or a
/// full address. Without a scheme it is http, on `default_port` unless it names one. A custom endpoint (0) has no port of
/// its own and may be sent a key, so a name on the internet is https there. A trailing `/v1` is dropped:
/// Claude Code adds it. So are a user name and password: the address goes on Claude Code's command line
/// (`settings_env`), which other programs can read. None for an address that isn't http(s).
pub fn normalize_host(raw: &str, default_port: u16) -> Option<String> {
    let raw = raw.trim();
    let has_scheme = raw.contains("://");
    let raw = if has_scheme { raw } else { raw.trim_end_matches('/') };
    if raw.is_empty() {
        return None;
    }
    let text = match (has_scheme, raw.starts_with(':')) {
        (true, _) => raw.to_string(),
        (false, true) => format!("http://127.0.0.1{raw}"),
        (false, false) => format!("http://{raw}"),
    };
    let mut url = reqwest::Url::parse(&text).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if !has_scheme && default_port == 0 && on_the_internet(&url) {
        // The provisional HTTP parser already removed an explicit :80. Preserve the editor's chosen port.
        url = reqwest::Url::parse(&format!("https://{raw}")).ok()?;
    }
    if matches!(url.host_str()?, "0.0.0.0" | "[::]") {
        url.set_host(Some("127.0.0.1")).ok()?;
    }
    if !has_scheme && url.port().is_none() && default_port != 0 {
        url.set_port(Some(default_port)).ok()?;
    }
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    let mut out = url.to_string();
    while out.ends_with('/') {
        out.pop();
    }
    if let Some(base) = out.strip_suffix("/v1") {
        out = base.to_string();
    }
    Some(out)
}

/// A name other people's computers can look up, unlike an IP address, `localhost` or a name on the editor's own network.
fn on_the_internet(url: &reqwest::Url) -> bool {
    let Some(url::Host::Domain(name)) = url.host() else { return false };
    name.contains('.') && ![".localhost", ".local", ".lan", ".internal", ".home.arpa", ".ts.net"].iter().any(|own| name.ends_with(own))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Local {
    pub url: String,
    pub disabled: bool,
}

#[derive(Clone, PartialEq)]
pub struct Remote {
    pub key: Option<String>,
    pub disabled: bool,
}

impl std::fmt::Debug for Remote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Remote").field("key", &self.key.as_ref().map(|_| "[set]")).field("disabled", &self.disabled).finish()
    }
}

/// A custom endpoint: no address means it isn't set up.
#[derive(Clone, PartialEq)]
pub struct Custom {
    pub url: Option<String>,
    pub key: Option<String>,
    pub disabled: bool,
}

impl std::fmt::Debug for Custom {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Custom").field("url", &self.url).field("key", &self.key.as_ref().map(|_| "[set]")).field("disabled", &self.disabled).finish()
    }
}

/// Where each provider is and whether it is on, as the host's environment (`with_settings`) says.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub ollama: Local,
    pub lmstudio: Local,
    pub openrouter: Remote,
    pub custom: Custom,
}

pub fn resolve(env: &HashMap<String, String>) -> Resolved {
    let off = |k: &str| disabled(env, k);
    let host = |var: &str, port: u16, default: &str| env_get(env, var).and_then(|v| normalize_host(v, port)).unwrap_or_else(|| default.to_string());
    let key = |var: &str| env_get(env, var).map(str::trim).filter(|k| !k.is_empty()).map(str::to_string);
    Resolved {
        ollama: Local { url: host("OLLAMA_HOST", OLLAMA_PORT, OLLAMA_DEFAULT_URL), disabled: off(OLLAMA_OFF) },
        lmstudio: Local { url: host("LMSTUDIO_HOST", LMSTUDIO_PORT, LMSTUDIO_DEFAULT_URL), disabled: off(LMSTUDIO_OFF) },
        openrouter: Remote { key: key("OPENROUTER_API_KEY"), disabled: off(OPENROUTER_OFF) },
        custom: Custom { url: env_get(env, CUSTOM_URL).and_then(|v| normalize_host(v, 0)), key: key(CUSTOM_KEY), disabled: off(CUSTOM_OFF) },
    }
}

fn disabled(env: &HashMap<String, String>, key: &str) -> bool {
    env_get(env, key).is_some_and(|v| !v.is_empty() && v != "0")
}

pub(super) fn opencode_disabled(env: &HashMap<String, String>) -> bool {
    disabled(env, OPENCODE_OFF)
}

fn set_var(env: &mut HashMap<String, String>, key: &str, value: &str) {
    env_remove_ci(env, &[key]);
    env.insert(key.to_string(), value.to_string());
}

/// The environment with the saved settings in it. They win over the editor's own variables.
pub fn with_settings(mut env: HashMap<String, String>, s: &ProviderSettings) -> HashMap<String, String> {
    if s.opencode.disabled {
        set_var(&mut env, OPENCODE_OFF, "1");
    }
    for (host, off, local) in [("OLLAMA_HOST", OLLAMA_OFF, &s.ollama), ("LMSTUDIO_HOST", LMSTUDIO_OFF, &s.lmstudio)] {
        if let Some(url) = local.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            set_var(&mut env, host, url);
        }
        if local.disabled {
            set_var(&mut env, off, "1");
        }
    }
    if let Some(key) = s.openrouter.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        set_var(&mut env, "OPENROUTER_API_KEY", key);
        set_var(&mut env, KEY_SAVED, "1");
    }
    if s.openrouter.disabled {
        set_var(&mut env, OPENROUTER_OFF, "1");
    }
    let (custom, key) = custom_endpoint(&s.custom, &env);
    if !custom.url_from_env {
        if let Some(url) = s.custom.url.as_deref() {
            set_var(&mut env, CUSTOM_URL, url);
        }
    }
    env_remove_ci(&mut env, &[CUSTOM_KEY]);
    if let Some(key) = key {
        set_var(&mut env, CUSTOM_KEY, &key);
    }
    if s.custom.disabled {
        set_var(&mut env, CUSTOM_OFF, "1");
    }
    env
}

/// The environment for the three CLIs: a key saved in Settings is OpenRouter's alone, and a custom endpoint's key is
/// its own wherever it came from.
pub fn cli_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut out = env.clone();
    if env_get(&out, KEY_SAVED).is_some() {
        env_remove_ci(&mut out, &["OPENROUTER_API_KEY", KEY_SAVED]);
    }
    env_remove_ci(&mut out, &[CUSTOM_KEY]);
    out
}

/// The host's environment for its assistants: `child_env` with the saved provider settings in it.
pub fn host_env(paths: &Paths) -> HashMap<String, String> {
    with_settings(child_env(&paths.home), &paths.provider_settings())
}

impl HostRuntime {
    /// The environment detection and runs start from (`host_env`).
    pub(super) fn agent_env(&self) -> HashMap<String, String> {
        host_env(&self.paths)
    }
}

// ---------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------

/// Inherited headers may contain secrets. Only Scarlet's public attribution belongs on a provider run.
fn provider_headers(agent: &str) -> Option<String> {
    (agent == "openrouter").then(|| format!("HTTP-Referer: {OPENROUTER_REFERER}\nX-Title: {OPENROUTER_TITLE}"))
}

/// Claude Code's environment for a run on `agent`: pointed at the provider, with its token and the chosen model for
/// everything Claude Code does. A custom endpoint without a key gets a placeholder token, as a local server does.
/// `env` still has Scarlet's own variables: a custom endpoint's address and key are among them.
pub fn run_env(agent: &str, model: Option<&str>, env: &HashMap<String, String>) -> Result<HashMap<String, String>, String> {
    let r = resolve(env);
    let (base, token) = match agent {
        "ollama" => (r.ollama.url, "ollama".to_string()),
        "lmstudio" => (r.lmstudio.url, "lmstudio".to_string()),
        "openrouter" => (OPENROUTER_URL.to_string(), r.openrouter.key.ok_or(NO_OPENROUTER_KEY)?),
        "custom" => {
            let url = r.custom.url.ok_or(NO_CUSTOM_URL)?;
            if r.custom.key.is_some() && !can_send_custom_key(&url) {
                return Err(CUSTOM_HTTPS.into());
            }
            (url, r.custom.key.unwrap_or_else(|| "custom".to_string()))
        }
        other => return Err(format!("no runner for agent \"{other}\"")),
    };
    let model = model.filter(|m| !m.is_empty()).ok_or_else(|| format!("Choose a model for {} first.", label(agent)))?;
    let mut out = env.clone();
    env_remove_ci(&mut out, &ELSEWHERE);
    env_remove_ci(&mut out, &MODEL_VARS);
    env_remove_ci(&mut out, &["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "OPENROUTER_API_KEY", KEY_SAVED, CUSTOM_KEY]);
    if let Some(headers) = provider_headers(agent) {
        out.insert("ANTHROPIC_CUSTOM_HEADERS".into(), headers);
    }
    out.insert("ANTHROPIC_BASE_URL".into(), base);
    out.insert("ANTHROPIC_AUTH_TOKEN".into(), token);
    // There but empty, so Claude Code takes the token and no key of the editor's.
    out.insert("ANTHROPIC_API_KEY".into(), String::new());
    for var in MODEL_VARS {
        out.insert(var.into(), model.to_string());
    }
    out.insert("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into());
    // The same prompt start on every turn, so a local server can reuse what it has already read.
    out.insert("CLAUDE_CODE_ATTRIBUTION_HEADER".into(), "0".into());
    Ok(out)
}

/// What a provider's run also puts in Claude Code's `--settings`, so an `env` block in the editor's own
/// ~/.claude/settings.json can't send it elsewhere. Never a key: the command line can be read by other programs.
const SETTINGS_VARS: [&str; 10] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "CLAUDE_CODE_ATTRIBUTION_HEADER",
];

/// The `env` for Claude Code's `--settings` on a provider's run (`run_env` made `env`). None for Claude's own runs.
pub fn settings_env(agent: &str, env: &HashMap<String, String>) -> Option<BTreeMap<String, String>> {
    if !is_extra_provider(agent) {
        return None;
    }
    let mut settings: BTreeMap<_, _> = SETTINGS_VARS.iter().filter_map(|k| env.get(*k).map(|v| (k.to_string(), v.clone()))).collect();
    // Override headers in the user's Claude settings too, without ever copying a header from the environment.
    settings.insert("ANTHROPIC_CUSTOM_HEADERS".into(), provider_headers(agent).unwrap_or_default());
    Some(settings)
}

// ---------------------------------------------------------------------------
// Finding them
// ---------------------------------------------------------------------------

/// What a server answered: its models (id and name), its version, whether it took the key, and (a custom endpoint)
/// whether it was sent one.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Found {
    pub models: Vec<(String, String)>,
    pub inputs: BTreeMap<String, Vec<String>>,
    pub version: Option<String>,
    pub signed_in: bool,
    pub keyed: bool,
}

fn input_modalities(value: Option<&Value>, ollama: bool) -> Vec<String> {
    let mut inputs = Vec::new();
    for raw in value.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let kind = match raw.trim().to_ascii_lowercase().as_str() {
            "completion" if ollama => "text".to_string(),
            "vision" if ollama => "image".to_string(),
            kind @ ("text" | "image" | "audio" | "video") => kind.to_string(),
            _ => continue,
        };
        if !inputs.contains(&kind) {
            inputs.push(kind);
        }
    }
    inputs
}

fn listed_inputs(list: &Value, studio: bool) -> BTreeMap<String, Vec<String>> {
    let mut result = BTreeMap::new();
    for entry in list.get("data").and_then(Value::as_array).into_iter().flatten() {
        let Some(id) = entry.get("id").and_then(Value::as_str) else { continue };
        let mut inputs = input_modalities(entry.get("input_modalities"), false);
        if inputs.is_empty() {
            inputs = input_modalities(entry.pointer("/architecture/input_modalities"), false);
        }
        if studio && inputs.is_empty() {
            match entry.get("type").and_then(Value::as_str) {
                Some("vlm") => inputs = vec!["text".into(), "image".into()],
                Some("llm") => inputs = vec!["text".into()],
                _ => {}
            }
        }
        result.entry(id.to_string()).or_insert(inputs);
    }
    result
}

/// The same check a run makes on its model (`run_agent`).
pub fn valid_model_id(m: &str) -> bool {
    m.starts_with(|c: char| c.is_ascii_alphanumeric()) && m.chars().all(|c| c.is_ascii_alphanumeric() || "._:/@+[]-".contains(c))
}

/// Ollama's `/api/tags`: the name of each model it has.
pub fn ollama_names(tags: &Value) -> Vec<String> {
    let list = tags.get("models").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|m| m.get("name").or_else(|| m.get("model")).and_then(Value::as_str)).map(str::to_string).collect()
}

/// Whether a model can edit: Ollama's `/api/show` lists `tools` among its capabilities. An older Ollama lists none,
/// and then only an embedding model is left out.
pub fn ollama_keeps(name: &str, show: Option<&Value>) -> bool {
    match show.and_then(|s| s.get("capabilities")).and_then(Value::as_array) {
        Some(caps) => caps.iter().any(|c| c.as_str() == Some("tools")),
        None => !name.to_ascii_lowercase().contains("embed"),
    }
}

/// Entries offered at the last successful probe, keyed by address and name. An empty list means
/// the server did not declare inputs. A timeout keeps the last answer for that entry.
static OLLAMA_LAST_ANSWER: StdMutex<BTreeMap<(String, String), Vec<String>>> = StdMutex::new(BTreeMap::new());

fn ollama_offers(url: &str, name: &str, show: Option<Option<&Value>>) -> Option<Vec<String>> {
    let key = (url.to_string(), name.to_string());
    let mut last = OLLAMA_LAST_ANSWER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(answer) = show else { return last.get(&key).cloned() };
    if !ollama_keeps(name, answer) {
        last.remove(&key);
        return None;
    }
    let inputs = input_modalities(answer.and_then(|a| a.get("capabilities")), true);
    last.insert(key, inputs.clone());
    Some(inputs)
}

/// LM Studio's `/api/v0/models`: its language and vision models. None when the answer has no list.
pub fn lmstudio_models(v0: &Value) -> Option<Vec<String>> {
    let list = v0.get("data")?.as_array()?;
    Some(list.iter()
        .filter(|m| matches!(m.get("type").and_then(Value::as_str), Some("llm" | "vlm")))
        .filter_map(|m| m.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect())
}

/// An OpenAI-style `/v1/models`, without embedding models.
pub fn openai_models(v1: &Value) -> Vec<String> {
    let list = v1.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|m| m.get("id").and_then(Value::as_str)).filter(|id| !id.to_ascii_lowercase().contains("embed")).map(str::to_string).collect()
}

/// A custom endpoint's `/v1/models`, Anthropic's shape or OpenAI's: each model's id and name (`display_name` or
/// `name`), without embedding models.
pub fn custom_models(v: &Value) -> Vec<(String, String)> {
    let list = v.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter()
        .filter_map(|m| {
            let id = m.get("id").and_then(Value::as_str)?;
            if id.to_ascii_lowercase().contains("embed") {
                return None;
            }
            let name = ["display_name", "name"].iter().find_map(|k| m.get(*k).and_then(Value::as_str).filter(|n| !n.trim().is_empty())).unwrap_or(id);
            Some((id.to_string(), name.to_string()))
        })
        .collect()
}

/// OpenRouter's `/v1/models`: each model's id and name.
pub fn openrouter_models(v: &Value) -> Vec<(String, String)> {
    let list = v.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter()
        .filter_map(|m| {
            let id = m.get("id").and_then(Value::as_str)?;
            let name = m.get("name").and_then(Value::as_str).filter(|n| !n.trim().is_empty()).unwrap_or(id);
            Some((id.to_string(), name.to_string()))
        })
        .collect()
}

/// The assistant entry for what a provider answered. One that didn't answer is not installed.
pub fn availability(id: &str, found: Option<Found>, model: Option<&String>) -> AgentAvailability {
    let Some(found) = found else {
        return AgentAvailability { id: id.into(), ..Default::default() };
    };
    let mut ids = Vec::new();
    let mut labels = BTreeMap::new();
    let mut options = BTreeMap::new();
    for (m, name) in found.models {
        if !valid_model_id(&m) || labels.contains_key(&m) {
            continue;
        }
        ids.push(m.clone());
        let mut entry = json!({ "efforts": [], "speeds": [] });
        if let Some(inputs) = found.inputs.get(&m).filter(|inputs| !inputs.is_empty()) {
            entry["inputModalities"] = json!(inputs);
        }
        options.insert(m.clone(), entry);
        labels.insert(m, name);
    }
    AgentAvailability {
        id: id.into(),
        installed: true,
        logged_in: Some(found.signed_in),
        auth: (id == "openrouter" || found.keyed).then(|| super::detect::API_KEY.to_string()),
        version: found.version,
        model: model.cloned(),
        models: Some(ids),
        model_labels: labels,
        model_options: options,
        ..Default::default()
    }
}

fn client(local: bool) -> Option<reqwest::Client> {
    let builder = reqwest::Client::builder().timeout(Duration::from_secs(3)).connect_timeout(Duration::from_secs(2));
    // A proxy set for the internet has nothing to do with a server on this computer.
    let builder = if local { builder.no_proxy() } else { builder.https_only(true) };
    builder.build().ok()
}

/// The JSON a request answered with, or the status it failed with (None when it got no answer).
async fn fetch(request: reqwest::RequestBuilder) -> Result<Value, Option<u16>> {
    let response = request.send().await.map_err(|_| None)?;
    let status = response.status();
    if !status.is_success() {
        return Err(Some(status.as_u16()));
    }
    response.json().await.map_err(|_| None)
}

/// What a model's `/api/show` answered: None when the server gave no answer (it couldn't be reached, or took too
/// long), else its JSON, or None inside when it refused or sent something else.
async fn show_answer(request: reqwest::RequestBuilder) -> Option<Option<Value>> {
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return Some(None);
    }
    Some(response.json().await.ok())
}

pub async fn probe_ollama(url: &str) -> Option<Found> {
    let client = client(true)?;
    let (tags, version) = tokio::join!(fetch(client.get(format!("{url}/api/tags"))), fetch(client.get(format!("{url}/api/version"))));
    let names = ollama_names(&tags.ok()?);
    let shows = futures_util::future::join_all(names.iter().map(|name| show_answer(client.post(format!("{url}/api/show")).json(&json!({ "model": name }))))).await;
    let mut models = Vec::new();
    let mut inputs = BTreeMap::new();
    for (name, show) in names.into_iter().zip(shows) {
        if let Some(list) = ollama_offers(url, &name, show.as_ref().map(Option::as_ref)) {
            inputs.insert(name.clone(), list);
            models.push((name.clone(), name));
        }
    }
    let version = version.ok().and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string));
    Some(Found { models, inputs, version, signed_in: true, keyed: false })
}

pub async fn probe_lmstudio(url: &str) -> Option<Found> {
    let client = client(true)?;
    let native = fetch(client.get(format!("{url}/api/v0/models"))).await.ok();
    let (ids, inputs) = match native.as_ref().and_then(|v| lmstudio_models(v).map(|ids| (ids, listed_inputs(v, true)))) {
        Some(entries) => entries,
        None => {
            let list = fetch(client.get(format!("{url}/v1/models"))).await.ok()?;
            (openai_models(&list), listed_inputs(&list, false))
        }
    };
    Some(Found { models: ids.into_iter().map(|id| (id.clone(), id)).collect(), inputs, signed_in: true, ..Default::default() })
}

/// Whether an address is this computer, where a proxy set for the internet doesn't apply.
fn is_loopback(url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(url) else { return false };
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn can_send_custom_key(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| match parsed.scheme() {
        "https" => true,
        "http" => is_loopback(url),
        _ => false,
    })
}

/// A custom endpoint's models, from `GET {url}/v1/models` with the key as a bearer token, as Claude Code will send it.
/// A refusal (401 or 403) is reachable but signed out, so Settings can say the key wasn't accepted. The key goes only
/// in the header, to the configured endpoint only. Keyless servers can still use plain HTTP on a local network.
pub async fn probe_custom(url: &str, key: Option<&str>) -> Option<Found> {
    if key.is_some() && !can_send_custom_key(url) {
        return None;
    }
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).connect_timeout(Duration::from_secs(2));
    let client = if key.is_some() { client.redirect(reqwest::redirect::Policy::none()) } else { client };
    let client = if is_loopback(url) { client.no_proxy() } else { client }.build().ok()?;
    let request = client.get(format!("{url}/v1/models"));
    let request = match key {
        Some(key) => request.bearer_auth(key),
        None => request,
    };
    let keyed = key.is_some();
    match fetch(request).await {
        Ok(v) => Some(Found { models: custom_models(&v), inputs: listed_inputs(&v, false), version: None, signed_in: true, keyed }),
        Err(Some(401 | 403)) => Some(Found { keyed, ..Default::default() }),
        Err(_) => None,
    }
}

/// `base` is OPENROUTER_URL outside tests.
pub async fn probe_openrouter(base: &str, key: &str) -> Option<Found> {
    let client = if base == OPENROUTER_URL { client(false)? } else { client(true)? };
    let (models, account) = tokio::join!(
        fetch(
            client
                .get(format!("{base}/v1/models?supported_parameters=tools"))
                .header("HTTP-Referer", OPENROUTER_REFERER)
                .header("X-Title", OPENROUTER_TITLE),
        ),
        fetch(
            client
                .get(format!("{base}/v1/key"))
                .bearer_auth(key)
                .header("HTTP-Referer", OPENROUTER_REFERER)
                .header("X-Title", OPENROUTER_TITLE),
        ),
    );
    let list = models.ok()?;
    Some(Found {
        models: openrouter_models(&list), inputs: listed_inputs(&list, false),
        version: None, signed_in: !matches!(account, Err(Some(401 | 403))), keyed: true,
    })
}

/// One entry per provider, in the order Ollama, LM Studio, OpenRouter, custom endpoint. Each asks its server at once,
/// briefly, and one that doesn't answer (or a custom endpoint with no address) is just not installed.
pub async fn detect(env: &HashMap<String, String>, models: &HashMap<String, String>) -> Vec<AgentAvailability> {
    let r = resolve(env);
    let ollama = async { if r.ollama.disabled { None } else { probe_ollama(&r.ollama.url).await } };
    let lmstudio = async { if r.lmstudio.disabled { None } else { probe_lmstudio(&r.lmstudio.url).await } };
    let openrouter = async {
        match (&r.openrouter.key, r.openrouter.disabled) {
            (Some(key), false) => probe_openrouter(OPENROUTER_URL, key).await,
            _ => None,
        }
    };
    let custom = async {
        match (&r.custom.url, r.custom.disabled) {
            (Some(url), false) => probe_custom(url, r.custom.key.as_deref()).await,
            _ => None,
        }
    };
    let (o, l, x, c) = tokio::join!(ollama, lmstudio, openrouter, custom);
    [("ollama", o), ("lmstudio", l), ("openrouter", x), ("custom", c)].into_iter().map(|(id, found)| availability(id, found, models.get(id))).collect()
}

/// Their runs go through Claude Code: without it none of them can run.
pub fn through_claude(found: Vec<AgentAvailability>, claude_installed: bool) -> Vec<AgentAvailability> {
    if claude_installed {
        return found;
    }
    found.into_iter().map(|a| AgentAvailability { id: a.id, ..Default::default() }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn reads_a_server_address_the_way_ollama_does() {
        let n = |raw: &str| normalize_host(raw, 11434);
        assert_eq!(n("127.0.0.1:11500").as_deref(), Some("http://127.0.0.1:11500"));
        assert_eq!(n("localhost").as_deref(), Some("http://localhost:11434"));
        assert_eq!(n("0.0.0.0").as_deref(), Some("http://127.0.0.1:11434"));
        assert_eq!(n("0.0.0.0:9000").as_deref(), Some("http://127.0.0.1:9000"));
        assert_eq!(n(":9000").as_deref(), Some("http://127.0.0.1:9000"));
        assert_eq!(n("[::]").as_deref(), Some("http://127.0.0.1:11434"));
        assert_eq!(n("gpu-box.local:8080/").as_deref(), Some("http://gpu-box.local:8080"));
        // A full address keeps its own port, or the scheme's.
        assert_eq!(n("https://ollama.example.com").as_deref(), Some("https://ollama.example.com"));
        assert_eq!(n("http://10.0.0.5:11434/").as_deref(), Some("http://10.0.0.5:11434"));
        // Claude Code adds /v1 itself.
        assert_eq!(normalize_host("http://localhost:1234/v1", 1234).as_deref(), Some("http://localhost:1234"));
        for bad in ["", "  ", "ftp://host", "file:///etc", "http://"] {
            assert_eq!(n(bad), None, "{bad:?}");
        }
        // A custom endpoint's key goes to its address, so a name on the internet is https unless it says otherwise.
        let custom = |raw: &str| normalize_host(raw, 0);
        assert_eq!(custom("gateway.example:8443/v1").as_deref(), Some("https://gateway.example:8443"));
        assert_eq!(custom("gateway.example:80").as_deref(), Some("https://gateway.example:80"));
        assert_eq!(custom("http://gateway.example").as_deref(), Some("http://gateway.example"));
        for own in ["127.0.0.1:4000", "localhost:4000", "gpu-box:4000", "gpu-box.local:4000", "10.0.0.5:4000"] {
            assert_eq!(custom(own), Some(format!("http://{own}")));
        }
    }

    /// The address goes on Claude Code's command line (`settings_env`), which other programs can read.
    #[test]
    fn an_address_keeps_no_user_name_or_password() {
        let n = |raw: &str| normalize_host(raw, 11434);
        assert_eq!(n("http://ana:s3cret@gpu-box:8080/v1").as_deref(), Some("http://gpu-box:8080"));
        assert_eq!(n("ana:s3cret@gpu-box").as_deref(), Some("http://gpu-box:11434"));
        assert_eq!(n("https://t0ken@ollama.example.com/").as_deref(), Some("https://ollama.example.com"));
        let run = run_env("ollama", Some("qwen3"), &env(&[("OLLAMA_HOST", "http://ana:s3cret@gpu-box:8080")])).unwrap();
        let on_the_command_line = settings_env("ollama", &run).unwrap();
        assert_eq!(on_the_command_line.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://gpu-box:8080"));
        assert!(!format!("{on_the_command_line:?}").contains("s3cret"));
    }

    #[test]
    fn saved_settings_win_over_the_environment() {
        let base = env(&[("OLLAMA_HOST", "0.0.0.0"), ("LMSTUDIO_HOST", "studio:4321"), ("OPENROUTER_API_KEY", "sk-or-env"), ("PATH", "/bin")]);
        // Nothing saved: the environment, read as Ollama reads it.
        let r = resolve(&with_settings(base.clone(), &ProviderSettings::default()));
        assert_eq!(r.ollama, Local { url: "http://127.0.0.1:11434".into(), disabled: false });
        assert_eq!(r.lmstudio.url, "http://studio:4321");
        assert_eq!(r.openrouter.key.as_deref(), Some("sk-or-env"));
        // Nothing anywhere: the defaults.
        let none = resolve(&HashMap::new());
        assert_eq!((none.ollama.url.as_str(), none.lmstudio.url.as_str(), none.openrouter.key.as_deref()), (OLLAMA_DEFAULT_URL, LMSTUDIO_DEFAULT_URL, None));
        // Saved values replace them.
        let saved = ProviderSettings {
            ollama: LocalSettings { url: Some("http://gpu:11434".into()), disabled: false },
            lmstudio: LocalSettings { url: None, disabled: true },
            openrouter: KeySettings { api_key: Some("sk-or-saved".into()), disabled: true },
            ..Default::default()
        };
        let merged = with_settings(base, &saved);
        let r = resolve(&merged);
        assert_eq!(r.ollama.url, "http://gpu:11434");
        assert_eq!(r.lmstudio, Local { url: "http://studio:4321".into(), disabled: true });
        assert_eq!((r.openrouter.key.as_deref(), r.openrouter.disabled), (Some("sk-or-saved"), true));
        // A saved key stays out of the three CLIs. One from the editor's own environment is theirs already.
        let cli = cli_env(&merged);
        assert!(!cli.contains_key("OPENROUTER_API_KEY") && !cli.contains_key(KEY_SAVED) && cli.contains_key("PATH"));
        assert_eq!(cli_env(&env(&[("OPENROUTER_API_KEY", "sk-or-env")])).get("OPENROUTER_API_KEY").map(String::as_str), Some("sk-or-env"));
        // Nothing prints the key.
        assert!(!format!("{saved:?} {r:?}").contains("sk-or-saved"));
    }

    #[test]
    fn settings_show_whether_there_is_a_key_and_never_the_key() {
        let saved = ProviderSettings { openrouter: KeySettings { api_key: Some("sk-or-saved".into()), disabled: false }, ..Default::default() };
        let shown = serde_json::to_value(view(&saved, &env(&[("OPENROUTER_API_KEY", "sk-or-env")]))).unwrap();
        assert_eq!(shown, json!({
            "opencode": { "disabled": false },
            "ollama": { "url": null, "disabled": false },
            "lmstudio": { "url": null, "disabled": false },
            "openrouter": { "hasKey": true, "keyFromEnv": false, "disabled": false },
            "custom": { "url": null, "urlFromEnv": false, "hasKey": false, "keyFromEnv": false, "disabled": false },
        }));
        let from_env = view(&ProviderSettings::default(), &env(&[("OPENROUTER_API_KEY", "sk-or-env")]));
        assert_eq!(from_env.openrouter, KeyView { has_key: true, key_from_env: true, disabled: false });
        assert_eq!(view(&ProviderSettings::default(), &HashMap::new()).openrouter, KeyView { has_key: false, key_from_env: false, disabled: false });
        // A custom endpoint: saved first, else the environment's, and never its key.
        let gateway = ProviderSettings { custom: CustomSettings { url: Some("https://gw.example".into()), api_key: Some("sk-gw-saved".into()), disabled: false }, ..Default::default() };
        let env_gateway = env(&[(CUSTOM_URL, "127.0.0.1:10100/v1"), (CUSTOM_KEY, "sk-gw-env")]);
        let shown = view(&gateway, &env_gateway).custom;
        assert_eq!(shown, CustomView { url: Some("https://gw.example".into()), url_from_env: false, has_key: true, key_from_env: false, disabled: false, problem: None });
        assert!(!serde_json::to_string(&view(&gateway, &env_gateway)).unwrap().contains("sk-gw"));
        assert_eq!(view(&ProviderSettings::default(), &env_gateway).custom,
            CustomView { url: Some("http://127.0.0.1:10100".into()), url_from_env: true, has_key: true, key_from_env: true, disabled: false, problem: None });
    }

    #[test]
    fn a_custom_endpoint_is_an_address_and_maybe_a_key() {
        let mut s = ProviderSettings::default();
        // An address is read like the others, with no port of its own; a key is kept as typed.
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": " http://ana:pw@127.0.0.1:10100/v1/ ", "apiKey": " sk-gw-1 " })).unwrap().apply(&mut s);
        assert_eq!(s.custom, CustomSettings { url: Some("http://127.0.0.1:10100".into()), api_key: Some("sk-gw-1".into()), disabled: false });
        // The same server at another path keeps its key. Another server never gets it, and neither does plain http on the same name.
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": "http://127.0.0.1:10100/anthropic" })).unwrap().apply(&mut s);
        assert_eq!(s.custom.api_key.as_deref(), Some("sk-gw-1"));
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": "gateway.example/anthropic" })).unwrap().apply(&mut s);
        assert_eq!((s.custom.url.as_deref(), s.custom.api_key.as_deref()), (Some("https://gateway.example/anthropic"), None));
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": "gateway.example/anthropic", "apiKey": "sk-gw-2" })).unwrap().apply(&mut s);
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": "http://gateway.example/anthropic" })).unwrap().apply(&mut s);
        assert_eq!((s.custom.url.as_deref(), s.custom.api_key.as_deref()), (Some("http://gateway.example/anthropic"), None));
        assert!(SettingsPatch::from_args(&json!({ "provider": "custom", "url": "http://gateway.example/anthropic", "apiKey": "sk-gw-3" })).is_err());
        SettingsPatch::from_args(&json!({ "provider": "custom", "url": "https://gateway.example/anthropic", "apiKey": "sk-gw-3" })).unwrap().apply(&mut s);
        assert_eq!(s.custom.api_key.as_deref(), Some("sk-gw-3"));
        // The key cleared alone, and the switch.
        SettingsPatch::from_args(&json!({ "provider": "custom", "apiKey": null, "disabled": true })).unwrap().apply(&mut s);
        assert_eq!(s.custom, CustomSettings { url: Some("https://gateway.example/anthropic".into()), api_key: None, disabled: true });
        assert!(SettingsPatch::from_args(&json!({ "provider": "custom", "url": "ftp://box" })).is_err());
        assert!(!format!("{:?}", CustomSettings { api_key: Some("sk-gw-1".into()), ..Default::default() }).contains("sk-gw-1"));

        // Saved, it is in the host's environment; its key stays out of the three CLIs wherever it came from.
        let saved = ProviderSettings { custom: CustomSettings { url: Some("http://127.0.0.1:10100".into()), api_key: Some("sk-gw-1".into()), disabled: false }, ..Default::default() };
        let merged = with_settings(env(&[(CUSTOM_URL, "http://elsewhere:1"), ("PATH", "/bin")]), &saved);
        let r = resolve(&merged);
        assert_eq!((r.custom.url.as_deref(), r.custom.key.as_deref(), r.custom.disabled), (Some("http://127.0.0.1:10100"), Some("sk-gw-1"), false));
        assert!(!format!("{r:?}").contains("sk-gw-1"));
        assert!(!cli_env(&merged).contains_key(CUSTOM_KEY) && cli_env(&merged).contains_key("PATH"));
        assert!(!cli_env(&env(&[(CUSTOM_KEY, "sk-gw-env")])).contains_key(CUSTOM_KEY));
        assert_eq!(resolve(&HashMap::new()).custom, Custom { url: None, key: None, disabled: false });

        // The environment's key came with its own address: it isn't sent to a server saved in Settings, unless it's that one.
        let env_gateway = env(&[(CUSTOM_URL, "https://elsewhere:1"), (CUSTOM_KEY, "sk-gw-env")]);
        let at = |url: &str| ProviderSettings { custom: CustomSettings { url: Some(url.into()), ..Default::default() }, ..Default::default() };
        assert_eq!(resolve(&with_settings(env_gateway.clone(), &at("http://127.0.0.1:10100"))).custom.key, None);
        assert!(!view(&at("http://127.0.0.1:10100"), &env_gateway).custom.has_key);
        assert_eq!(resolve(&with_settings(env_gateway, &at("https://elsewhere:1/v2"))).custom.key.as_deref(), Some("sk-gw-env"));

        // A run: its key as the token, or a placeholder when it needs none, and never under the key's own name.
        let run = run_env("custom", Some("claude-sonnet-4-5"), &merged).unwrap();
        assert_eq!((run["ANTHROPIC_BASE_URL"].as_str(), run["ANTHROPIC_AUTH_TOKEN"].as_str()), ("http://127.0.0.1:10100", "sk-gw-1"));
        assert!(!run.contains_key(CUSTOM_KEY));
        assert!(!format!("{:?}", settings_env("custom", &run).unwrap()).contains("sk-gw-1"));
        let keyless = run_env("custom", Some("qwen3-coder"), &env(&[(CUSTOM_URL, "http://127.0.0.1:10100")])).unwrap();
        assert_eq!(keyless["ANTHROPIC_AUTH_TOKEN"], "custom");
        assert_eq!(run_env("custom", Some("m"), &HashMap::new()).unwrap_err(), NO_CUSTOM_URL);
        assert_eq!(run_env("custom", None, &merged).unwrap_err(), "Choose a model for Custom endpoint first.");
        // Another provider's run doesn't carry it.
        assert!(!run_env("ollama", Some("qwen3"), &merged).unwrap().values().any(|v| v.contains("sk-gw-1")));
        // A gateway takes as many runs as the CLIs.
        assert!(!is_local("custom"));
    }

    #[test]
    fn a_custom_key_needs_its_own_matching_origin_even_after_restart() {
        assert!(SettingsPatch::from_args(&json!({ "provider": "custom", "apiKey": "unbound" })).is_err());
        let unbound: ProviderSettings = serde_json::from_value(json!({ "custom": { "apiKey": "old" } })).unwrap();
        for address in ["https://first.example", "https://second.example"] {
            let base = env(&[(CUSTOM_URL, address)]);
            assert!(!view(&unbound, &base).custom.has_key);
            let merged = with_settings(base, &unbound);
            assert!(!merged.contains_key(CUSTOM_KEY));
            assert_eq!(run_env("custom", Some("m"), &merged).unwrap()["ANTHROPIC_AUTH_TOKEN"], "custom");
        }
        let saved: ProviderSettings = serde_json::from_value(json!({ "custom": { "url": "https://gateway.example/new" } })).unwrap();
        for address in ["", "ftp://invalid", "https://gateway.example:444"] {
            let base = env(&[(CUSTOM_URL, address), (CUSTOM_KEY, "old")]);
            assert!(!view(&saved, &base).custom.has_key);
            assert!(!with_settings(base, &saved).contains_key(CUSTOM_KEY));
        }
        let base = env(&[(CUSTOM_URL, "https://GATEWAY.example:443/other"), (CUSTOM_KEY, "paired")]);
        assert!(view(&saved, &base).custom.key_from_env);
        assert_eq!(with_settings(base, &saved)[CUSTOM_KEY], "paired");
    }

    #[test]
    fn a_remote_custom_key_requires_https_on_save_and_on_existing_runs() {
        for address in ["192.0.2.1:4000", "[2001:db8::1]:4000", "10.0.0.8", "http://gateway.example", "http://127.example", "http://localhost.example"] {
            assert!(SettingsPatch::from_args(&json!({ "provider": "custom", "url": address, "apiKey": "test" })).is_err());
            let base = env(&[(CUSTOM_URL, address), (CUSTOM_KEY, "test")]);
            assert_eq!(view(&ProviderSettings::default(), &base).custom.problem, Some(CUSTOM_HTTPS));
            assert_eq!(run_env("custom", Some("m"), &base).unwrap_err(), CUSTOM_HTTPS);
        }
        for address in ["https://192.0.2.1", "http://localhost", "http://127.0.0.2", "http://[::1]"] {
            let base = env(&[(CUSTOM_URL, address), (CUSTOM_KEY, "test")]);
            assert_eq!(run_env("custom", Some("m"), &base).unwrap()["ANTHROPIC_AUTH_TOKEN"], "test");
        }
        let lan = env(&[(CUSTOM_URL, "http://gpu-box")]);
        assert_eq!(run_env("custom", Some("m"), &lan).unwrap()["ANTHROPIC_AUTH_TOKEN"], "custom");
    }

    #[test]
    fn opencode_defaults_on_and_only_accepts_a_switch() {
        let mut settings: ProviderSettings = serde_json::from_value(json!({ "ollama": { "disabled": true } })).unwrap();
        assert!(!is_extra_provider("opencode"));
        assert!(!view(&settings, &HashMap::new()).opencode.disabled);
        for disabled in [true, false] {
            SettingsPatch::from_args(&json!({ "provider": "opencode", "disabled": disabled })).unwrap().apply(&mut settings);
            let displayed = serde_json::to_value(view(&settings, &HashMap::new())).unwrap();
            assert_eq!(displayed["opencode"], json!({ "disabled": disabled }));
            assert_eq!(opencode_disabled(&cli_env(&with_settings(HashMap::new(), &settings))), disabled);
            assert!(settings.ollama.disabled);
        }
        for field in ["url", "apiKey"] {
            assert!(SettingsPatch::from_args(&json!({ "provider": "opencode", (field): null })).is_err());
        }
    }

    #[test]
    fn a_save_changes_only_the_fields_it_sends() {
        let mut s = ProviderSettings {
            ollama: LocalSettings { url: Some("http://gpu:11434".into()), disabled: false },
            openrouter: KeySettings { api_key: Some("sk-or-old".into()), disabled: false },
            ..Default::default()
        };
        // Turned off: the address stays.
        SettingsPatch::from_args(&json!({ "provider": "ollama", "disabled": true })).unwrap().apply(&mut s);
        assert_eq!(s.ollama, LocalSettings { url: Some("http://gpu:11434".into()), disabled: true });
        // An address, trimmed and read; then cleared with null, and with empty text.
        SettingsPatch::from_args(&json!({ "provider": "lmstudio", "url": " http://studio:1234/v1/ " })).unwrap().apply(&mut s);
        assert_eq!(s.lmstudio.url.as_deref(), Some("http://studio:1234"));
        SettingsPatch::from_args(&json!({ "provider": "ollama", "url": "localhost:11500" })).unwrap().apply(&mut s);
        assert_eq!(s.ollama.url.as_deref(), Some("http://localhost:11500"));
        SettingsPatch::from_args(&json!({ "provider": "lmstudio", "url": null })).unwrap().apply(&mut s);
        assert_eq!(s.lmstudio.url, None);
        SettingsPatch::from_args(&json!({ "provider": "ollama", "url": "", "disabled": null })).unwrap().apply(&mut s);
        assert_eq!(s.ollama, LocalSettings { url: None, disabled: true });
        // A key, replaced and cleared.
        SettingsPatch::from_args(&json!({ "provider": "openrouter", "apiKey": "sk-or-new" })).unwrap().apply(&mut s);
        assert_eq!(s.openrouter.api_key.as_deref(), Some("sk-or-new"));
        SettingsPatch::from_args(&json!({ "provider": "openrouter", "apiKey": "  " })).unwrap().apply(&mut s);
        assert_eq!(s.openrouter.api_key, None);
        // What can't be saved is refused, and nothing changes.
        for bad in [
            json!({ "provider": "claude", "disabled": true }),
            json!({ "disabled": true }),
            json!({ "provider": "ollama", "url": "http://" }),
            json!({ "provider": "ollama", "url": "ftp://box" }),
            json!({ "provider": "ollama", "url": 5 }),
            json!({ "provider": "ollama", "disabled": "yes" }),
            json!({ "provider": "ollama", "apiKey": "x" }),
            json!({ "provider": "openrouter", "url": "https://elsewhere.example" }),
        ] {
            assert!(SettingsPatch::from_args(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_run_goes_to_the_provider_with_its_model_and_nothing_else() {
        let base = env(&[
            ("PATH", "/bin"),
            ("OLLAMA_HOST", "gpu:11500"),
            ("ANTHROPIC_API_KEY", "sk-ant-mine"),
            ("anthropic_base_url", "https://proxy.example"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "oauth"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("ANTHROPIC_VERTEX_BASE_URL", "https://vertex"),
            ("OPENROUTER_API_KEY", "sk-or-secret"),
            (KEY_SAVED, "1"),
        ]);
        let run = run_env("ollama", Some("qwen3:30b"), &base).unwrap();
        assert_eq!(run.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://gpu:11500"));
        assert_eq!(run.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str), Some("ollama"));
        assert_eq!(run.get("ANTHROPIC_API_KEY").map(String::as_str), Some(""));
        for var in MODEL_VARS {
            assert_eq!(run.get(var).map(String::as_str), Some("qwen3:30b"), "{var}");
        }
        assert_eq!((run["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"].as_str(), run["CLAUDE_CODE_ATTRIBUTION_HEADER"].as_str()), ("1", "0"));
        for gone in ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_VERTEX_BASE_URL", "anthropic_base_url", "OPENROUTER_API_KEY", KEY_SAVED] {
            assert!(!run.contains_key(gone), "{gone}");
        }
        // No key of the editor's, OpenRouter's or Anthropic's, reaches a local model.
        assert!(!run.values().any(|v| v.contains("sk-or-secret") || v.contains("sk-ant-mine")));
        assert_eq!(run_env("lmstudio", Some("qwen/qwen3-8b"), &HashMap::new()).unwrap()["ANTHROPIC_BASE_URL"], LMSTUDIO_DEFAULT_URL);

        let routed = run_env("openrouter", Some("anthropic/claude-sonnet-4"), &base).unwrap();
        assert_eq!((routed["ANTHROPIC_BASE_URL"].as_str(), routed["ANTHROPIC_AUTH_TOKEN"].as_str()), ("https://openrouter.ai/api", "sk-or-secret"));
        assert_eq!(routed["ANTHROPIC_CUSTOM_HEADERS"], "HTTP-Referer: https://github.com/Forward-Future/scarlet\nX-Title: Scarlet");
        let routed_settings = settings_env("openrouter", &routed).unwrap();
        assert_eq!(routed_settings["ANTHROPIC_CUSTOM_HEADERS"], routed["ANTHROPIC_CUSTOM_HEADERS"]);
        assert!(!run.contains_key("ANTHROPIC_CUSTOM_HEADERS"));
        assert_eq!(settings_env("ollama", &run).unwrap()["ANTHROPIC_CUSTOM_HEADERS"], "");
        assert!(!routed.contains_key("OPENROUTER_API_KEY"));
        // Without a key or a model there is no run.
        assert_eq!(run_env("openrouter", Some("x/y"), &HashMap::new()).unwrap_err(), NO_OPENROUTER_KEY);
        assert_eq!(run_env("ollama", None, &base).unwrap_err(), "Choose a model for Ollama first.");
        assert_eq!(run_env("lmstudio", Some(""), &base).unwrap_err(), "Choose a model for LM Studio first.");
    }

    #[test]
    fn switching_providers_never_carries_over_custom_headers() {
        let headers = "Authorization: Bearer dummy\r\nX-Workspace: private:123\nX-Title: Other";
        let base = env(&[
            ("OPENROUTER_API_KEY", "sk-or-key"), (CUSTOM_URL, "https://gateway.example"),
            ("ANTHROPIC_CUSTOM_HEADERS", headers), ("Anthropic_Custom_Headers", "X-Proxy-Key: dummy"),
        ]);
        for agent in ["ollama", "lmstudio", "custom", "openrouter"] {
            let run = run_env(agent, Some("m"), &base).unwrap();
            let expected = (agent == "openrouter").then_some("HTTP-Referer: https://github.com/Forward-Future/scarlet\nX-Title: Scarlet");
            assert!(!run.contains_key("Anthropic_Custom_Headers"), "{agent}");
            assert_eq!(run.get("ANTHROPIC_CUSTOM_HEADERS").map(String::as_str), expected, "{agent}");
            let settings = settings_env(agent, &run).unwrap();
            assert_eq!(settings["ANTHROPIC_CUSTOM_HEADERS"], expected.unwrap_or_default(), "{agent}");
            assert!(!run.values().chain(settings.values()).any(|v| v.contains("dummy")), "{agent}");
        }
        assert_eq!(cli_env(&base)["ANTHROPIC_CUSTOM_HEADERS"], headers);
        assert!(settings_env("claude", &base).is_none());
    }

    #[test]
    fn reads_each_servers_model_list() {
        let tags = json!({ "models": [{ "name": "qwen3:30b" }, { "name": "nomic-embed-text:latest" }, { "model": "llama3.2:3b" }, { "size": 1 }] });
        assert_eq!(ollama_names(&tags), ["qwen3:30b", "nomic-embed-text:latest", "llama3.2:3b"]);
        assert!(ollama_names(&json!({})).is_empty());
        assert!(ollama_keeps("qwen3:30b", Some(&json!({ "capabilities": ["completion", "tools", "thinking"] }))));
        assert!(!ollama_keeps("gemma3:4b", Some(&json!({ "capabilities": ["completion", "vision"] }))));
        // An older Ollama says nothing of capabilities.
        assert!(ollama_keeps("llama3.2:3b", Some(&json!({ "modelfile": "" }))));
        assert!(!ollama_keeps("nomic-embed-text:latest", None));

        let v0 = json!({ "data": [
            { "id": "qwen/qwen3-8b", "type": "llm" }, { "id": "text-embedding-nomic", "type": "embeddings" }, { "id": "gemma-3-12b", "type": "vlm" },
        ] });
        assert_eq!(lmstudio_models(&v0).unwrap(), ["qwen/qwen3-8b", "gemma-3-12b"]);
        assert_eq!(lmstudio_models(&json!({ "error": "nope" })), None);
        assert_eq!(openai_models(&json!({ "data": [{ "id": "qwen/qwen3-8b" }, { "id": "text-embedding-nomic" }] })), ["qwen/qwen3-8b"]);

        let gateway = json!({ "data": [
            { "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5", "type": "model" }, { "id": "qwen3-coder", "object": "model" },
            { "id": "text-embedding-3-small" }, { "id": "glm-4.6", "name": "" },
        ] });
        assert_eq!(custom_models(&gateway), [
            ("claude-sonnet-4-5".to_string(), "Claude Sonnet 4.5".to_string()), ("qwen3-coder".to_string(), "qwen3-coder".to_string()), ("glm-4.6".to_string(), "glm-4.6".to_string()),
        ]);
        let routed = json!({ "data": [{ "id": "anthropic/claude-sonnet-4", "name": "Anthropic: Claude Sonnet 4" }, { "id": "x-ai/grok-4" }] });
        assert_eq!(openrouter_models(&routed), [("anthropic/claude-sonnet-4".to_string(), "Anthropic: Claude Sonnet 4".to_string()), ("x-ai/grok-4".to_string(), "x-ai/grok-4".to_string())]);
    }

    #[test]
    fn an_entry_keeps_the_servers_order_and_only_ids_a_run_accepts() {
        let found = Found {
            inputs: BTreeMap::new(),
            models: [("zeta:1b", "zeta:1b"), ("--bare", "--bare"), ("alpha:7b", "Alpha"), ("zeta:1b", "again"), ("has space", "x")]
                .iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
            version: Some("0.12.3".into()),
            signed_in: true,
            keyed: false,
        };
        let entry = availability("ollama", Some(found), None);
        assert_eq!(entry.models.as_deref(), Some(&["zeta:1b".to_string(), "alpha:7b".to_string()][..]));
        assert_eq!(serde_json::to_value(&entry).unwrap(), json!({
            "id": "ollama", "installed": true, "loggedIn": true, "version": "0.12.3", "models": ["zeta:1b", "alpha:7b"],
            "modelLabels": { "zeta:1b": "zeta:1b", "alpha:7b": "Alpha" },
            "modelOptions": { "zeta:1b": { "efforts": [], "speeds": [] }, "alpha:7b": { "efforts": [], "speeds": [] } },
        }));
        let routed = availability("openrouter", Some(Found { signed_in: false, ..Default::default() }), Some(&"x/y".to_string()));
        assert_eq!((routed.auth.as_deref(), routed.logged_in, routed.model.as_deref(), routed.models), (Some("api_key"), Some(false), Some("x/y"), Some(vec![])));
        assert_eq!(serde_json::to_value(availability("lmstudio", None, None)).unwrap(), json!({ "id": "lmstudio", "installed": false }));
        // Without Claude Code none of them can run.
        let ready = vec![availability("ollama", Some(Found::default()), None)];
        assert!(through_claude(ready.clone(), true)[0].installed);
        assert_eq!(through_claude(ready, false), [AgentAvailability { id: "ollama".into(), ..Default::default() }]);
    }

    #[tokio::test]
    async fn asks_ollama_which_models_can_use_tools() {
        let server = super::super::api::fake::engine(|route, body| match route {
            "GET /api/tags" => (200, json!({ "models": [{ "name": "qwen3:30b" }, { "name": "gemma3:4b" }, { "name": "old:7b" }] }).to_string()),
            "GET /api/version" => (200, r#"{"version":"0.12.3"}"#.into()),
            "POST /api/show" if body.contains("qwen3") => (200, r#"{"capabilities":["completion","tools"]}"#.into()),
            "POST /api/show" if body.contains("gemma3") => (200, r#"{"capabilities":["completion","vision"]}"#.into()),
            "POST /api/show" => (200, "{}".into()),
            _ => (404, "{}".into()),
        }).await;
        let found = probe_ollama(&server.url).await.unwrap();
        assert_eq!(found.models.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["qwen3:30b", "old:7b"]);
        assert_eq!((found.version.as_deref(), found.signed_in), (Some("0.12.3"), true));
        // Nothing listening: not installed, and quickly.
        let started = std::time::Instant::now();
        assert_eq!(probe_ollama("http://127.0.0.1:1").await, None);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// A stand-in Ollama that hangs up without a word when `answer` gives None, as one too busy to answer in time does.
    async fn ollama_that_may_not_answer(answer: impl Fn(&str, &str) -> Option<(u16, String)> + Send + Sync + 'static) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let answer = std::sync::Arc::new(answer);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let answer = answer.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut chunk = [0u8; 4096];
                    // The head, then as much body as it announces.
                    let (head, body) = loop {
                        match stream.read(&mut chunk).await {
                            Ok(n) if n > 0 => raw.extend_from_slice(&chunk[..n]),
                            _ => return,
                        }
                        let text = String::from_utf8_lossy(&raw).into_owned();
                        let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                        let length = head.to_lowercase().lines().find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
                        if body.len() >= length {
                            break (head.to_string(), body.to_string());
                        }
                    };
                    let route = head.lines().next().and_then(|l| l.rsplit_once(' ')).map(|(route, _)| route.to_string()).unwrap_or_default();
                    let Some((status, reply)) = answer(&route, &body) else { return };
                    let head = format!("HTTP/1.1 {status} -\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", reply.len());
                    let _ = stream.write_all(format!("{head}{reply}").as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        url
    }

    /// The same steps as the other host's test (`apps/agent/src/providers.test.ts`), so the two stay alike.
    #[tokio::test]
    async fn an_ollama_model_whose_probe_got_no_answer_is_left_out_until_one_answers() {
        use std::sync::atomic::{AtomicU8, Ordering};
        let round = std::sync::Arc::new(AtomicU8::new(0));
        let at = round.clone();
        let url = ollama_that_may_not_answer(move |route, body| match (route, at.load(Ordering::SeqCst)) {
            ("GET /api/tags", _) => Some((200, json!({ "models": [{ "name": "qwen3:8b" }, { "name": "gemma3:4b" }, { "name": "llama3.1:8b" }, { "name": "busy:70b" }] }).to_string())),
            ("GET /api/version", _) => Some((200, r#"{"version":"0.12.3"}"#.into())),
            // Each answer decides: tools, no tools, an older Ollama's refusal of the question, and still nothing for one.
            ("POST /api/show", 1) if body.contains("qwen3") => Some((200, r#"{"capabilities":["completion","tools"]}"#.into())),
            ("POST /api/show", 1) if body.contains("gemma3") => Some((200, r#"{"capabilities":["completion"]}"#.into())),
            ("POST /api/show", 1) if body.contains("llama3.1") => Some((400, "{}".into())),
            // A later answer replaces the earlier one.
            ("POST /api/show", 3) if body.contains("qwen3") => Some((200, r#"{"capabilities":["completion"]}"#.into())),
            ("POST /api/show", 3) if body.contains("busy") => Some((200, r#"{"capabilities":["tools"]}"#.into())),
            _ => None,
        }).await;
        let models = |turn: u8| {
            round.store(turn, Ordering::SeqCst);
            let url = url.clone();
            async move { probe_ollama(&url).await.unwrap().models.into_iter().map(|(id, _)| id).collect::<Vec<_>>() }
        };
        // No probe answered (the server was busy loading a model): none is known to call tools, so none is offered.
        assert_eq!(models(0).await, Vec::<String>::new());
        assert_eq!(models(1).await, ["qwen3:8b", "llama3.1:8b"]);
        // Nothing answers again: what each last said stands, and the one never heard from stays out.
        assert_eq!(models(2).await, ["qwen3:8b", "llama3.1:8b"]);
        assert_eq!(models(3).await, ["llama3.1:8b", "busy:70b"]);
        assert_eq!(models(4).await, ["llama3.1:8b", "busy:70b"]);
        // The same names at another address were never asked there.
        let other = ollama_that_may_not_answer(|route, _| match route {
            "GET /api/tags" => Some((200, json!({ "models": [{ "name": "qwen3:8b" }, { "name": "llama3.1:8b" }] }).to_string())),
            _ => None,
        }).await;
        assert_eq!(probe_ollama(&other).await.unwrap().models, []);
    }

    #[tokio::test]
    async fn refreshes_inputs_alongside_the_list() {
        let server = super::super::api::fake::engine(|route, _| match route {
            "GET /api/v0/models" => (200, json!({ "data": [{ "id": "a", "type": "vlm" }, { "id": "b", "type": "llm" }] }).to_string()),
            "GET /v1/models?supported_parameters=tools" | "GET /v1/models" => (200, json!({ "data": [
                { "id": "a", "architecture": { "input_modalities": ["text", "audio", "video", "file", "audio"], "output_modalities": ["image"] } },
                { "id": "b", "input_modalities": ["text"], "output_modalities": ["audio"] },
                { "id": "c", "input_modalities": "image" }, { "id": "d", "input_modalities": ["file"] },
            ] }).to_string()),
            "GET /v1/key" => (200, "{}".into()),
            _ => (404, "{}".into()),
        }).await;
        let local = availability("lmstudio", probe_lmstudio(&server.url).await, None);
        assert_eq!(local.model_options["a"]["inputModalities"], json!(["text", "image"]));
        assert_eq!(local.model_options["b"]["inputModalities"], json!(["text"]));
        let routed = availability("openrouter", probe_openrouter(&server.url, "key").await, None);
        let custom = availability("custom", probe_custom(&server.url, None).await, None);
        for entry in [routed, custom] {
            assert_eq!(entry.model_options["a"]["inputModalities"], json!(["text", "audio", "video"]));
            assert_eq!(entry.model_options["b"]["inputModalities"], json!(["text"]));
            assert!(entry.model_options["c"].get("inputModalities").is_none());
            assert!(entry.model_options["d"].get("inputModalities").is_none());
        }
    }

    #[tokio::test]
    async fn a_local_timeout_keeps_the_last_inputs_until_a_fresh_answer() {
        let count = std::sync::atomic::AtomicUsize::new(0);
        let url = ollama_that_may_not_answer(move |route, _| match route {
            "GET /api/tags" => Some((200, json!({ "models": [{ "name": "sample" }] }).to_string())),
            "POST /api/show" => match count.fetch_add(1, std::sync::atomic::Ordering::Relaxed) {
                0 => Some((200, r#"{"capabilities":["tools","completion","vision"]}"#.into())),
                1 => None,
                _ => Some((200, r#"{"capabilities":["tools","completion"]}"#.into())),
            },
            _ => None,
        }).await;
        for expected in [json!(["text", "image"]), json!(["text", "image"]), json!(["text"])] {
            let found = availability("ollama", probe_ollama(&url).await, None);
            assert_eq!(found.model_options["sample"]["inputModalities"], expected);
        }
    }

    #[tokio::test]
    async fn falls_back_to_lm_studios_openai_list() {
        let native = super::super::api::fake::engine(|route, _| match route {
            "GET /api/v0/models" => (200, json!({ "data": [{ "id": "qwen/qwen3-8b", "type": "llm" }, { "id": "nomic-embed", "type": "embeddings" }] }).to_string()),
            _ => (404, "{}".into()),
        }).await;
        assert_eq!(probe_lmstudio(&native.url).await.unwrap().models, [("qwen/qwen3-8b".to_string(), "qwen/qwen3-8b".to_string())]);
        let older = super::super::api::fake::engine(|route, _| match route {
            "GET /v1/models" => (200, json!({ "data": [{ "id": "mistral-7b" }, { "id": "text-embedding-3" }] }).to_string()),
            _ => (404, "{}".into()),
        }).await;
        assert_eq!(probe_lmstudio(&older.url).await.unwrap().models, [("mistral-7b".to_string(), "mistral-7b".to_string())]);
    }

    #[tokio::test]
    async fn a_refused_openrouter_key_is_signed_out() {
        let server = super::super::api::fake::engine(|route, _| match route {
            "GET /v1/models?supported_parameters=tools" => (200, json!({ "data": [{ "id": "openai/gpt-5", "name": "OpenAI: GPT-5" }] }).to_string()),
            "GET /v1/key" => (401, r#"{"error":{"message":"No auth credentials found"}}"#.into()),
            _ => (404, "{}".into()),
        }).await;
        let found = probe_openrouter(&server.url, "sk-or-bad").await.unwrap();
        assert_eq!((found.models.len(), found.signed_in), (1, false));
    }

    #[tokio::test]
    async fn openrouter_probe_sends_attribution_headers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen_heads = std::sync::Arc::new(StdMutex::new(Vec::<String>::new()));
        let captured = seen_heads.clone();
        let serve = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let head = loop {
                    let n = socket.read(&mut chunk).await.unwrap();
                    if n == 0 {
                        break String::from_utf8_lossy(&raw).into_owned();
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&raw);
                    if let Some((h, _)) = text.split_once("\r\n\r\n") {
                        break h.to_string();
                    }
                };
                let body = if head.contains("/v1/key") {
                    "{}".to_string()
                } else {
                    json!({ "data": [{ "id": "vendor/model", "name": "Vendor Model" }] }).to_string()
                };
                captured.lock().unwrap().push(head);
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                socket.write_all(reply.as_bytes()).await.unwrap();
                let _ = socket.shutdown().await;
            }
        });
        let found = probe_openrouter(&url, "sk-or-test").await.unwrap();
        serve.await.unwrap();
        assert_eq!(found.models, vec![("vendor/model".to_string(), "Vendor Model".to_string())]);
        let heads = seen_heads.lock().unwrap();
        assert_eq!(heads.len(), 2);
        for head in heads.iter() {
            let lower = head.to_ascii_lowercase();
            assert!(lower.contains(&format!("http-referer: {}", OPENROUTER_REFERER.to_ascii_lowercase())), "{head}");
            assert!(lower.contains(&format!("x-title: {}", OPENROUTER_TITLE.to_ascii_lowercase())), "{head}");
        }
    }

    #[tokio::test]
    async fn a_keyed_custom_probe_does_not_follow_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let other = super::super::api::fake::engine(|_, _| (200, r#"{"data":[]}"#.into())).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let redirect = format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {}/v1/models\r\nContent-Length: 0\r\n\r\n", other.url);
        let serve = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
            socket.write_all(redirect.as_bytes()).await.unwrap();
        });
        assert_eq!(probe_custom(&url, Some("test")).await, None);
        serve.await.unwrap();
        assert!(other.seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn asks_a_custom_endpoint_for_its_models_with_the_key_as_a_bearer_token() {
        let server = super::super::api::fake::engine(|route, _| match route {
            "GET /v1/models" => (200, json!({ "data": [{ "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5" }, { "id": "nomic-embed" }] }).to_string()),
            _ => (404, "{}".into()),
        }).await;
        let found = probe_custom(&server.url, Some("sk-gw-1")).await.unwrap();
        assert_eq!((found.models, found.signed_in, found.keyed), (vec![("claude-sonnet-4-5".to_string(), "Claude Sonnet 4.5".to_string())], true, true));
        let entry = availability("custom", probe_custom(&server.url, None).await, None);
        assert_eq!((entry.installed, entry.logged_in, entry.auth.as_deref()), (true, Some(true), None));
        // A refusal: reachable, signed out, so Settings can say the key wasn't accepted.
        let refusing = super::super::api::fake::engine(|route, _| match route {
            "GET /v1/models" => (401, r#"{"error":{"type":"authentication_error"}}"#.into()),
            _ => (404, "{}".into()),
        }).await;
        let refused = availability("custom", probe_custom(&refusing.url, Some("sk-gw-bad")).await, None);
        assert_eq!((refused.installed, refused.logged_in, refused.auth.as_deref(), refused.models), (true, Some(false), Some("api_key"), Some(vec![])));
        // Nothing there, or an answer that isn't a model list's: not installed.
        assert_eq!(probe_custom("http://127.0.0.1:1", None).await, None);
        let broken = super::super::api::fake::engine(|_, _| (500, "{}".into())).await;
        assert_eq!(probe_custom(&broken.url, None).await, None);
        assert!(is_loopback("http://127.0.0.1:10100") && is_loopback("http://localhost:1") && is_loopback("http://[::1]:2"));
        assert!(!is_loopback("https://gw.example") && !is_loopback("http://10.0.0.5:4000"));
    }

    #[tokio::test]
    async fn detection_skips_a_provider_that_is_off_or_has_no_key() {
        let off = env(&[(OLLAMA_OFF, "1"), (LMSTUDIO_OFF, "1"), ("OPENROUTER_API_KEY", "sk-or-x"), (OPENROUTER_OFF, "1"), (CUSTOM_URL, "http://127.0.0.1:1"), (CUSTOM_OFF, "1")]);
        let found = detect(&off, &HashMap::new()).await;
        assert_eq!(found.iter().map(|a| (a.id.as_str(), a.installed)).collect::<Vec<_>>(), [("ollama", false), ("lmstudio", false), ("openrouter", false), ("custom", false)]);
        // Nowhere to reach and no key: none installed, and none of it is an error.
        let nowhere = env(&[("OLLAMA_HOST", "127.0.0.1:1"), ("LMSTUDIO_HOST", "127.0.0.1:1")]);
        assert!(detect(&nowhere, &HashMap::new()).await.iter().all(|a| !a.installed));
    }
}
