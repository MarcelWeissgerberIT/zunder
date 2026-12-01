//! Tokens: Zugangstoken und Demo-Links für die eingebaute App „Tokens“.
//!
//! Geheim sind der Token und der Link – in einem Demo-Link steckt oft selbst
//! ein Token. Beides verschlüsselt der Browser mit dem Schlüssel des
//! Passwort-Tresors (Schlüsselbund, `vault.rs`) und legt es als Karteikarte
//! `s-<kennung>` der App ab, gebunden an genau diese Kennung: Umgehängt zu
//! einem anderen Eintrag lässt es sich nicht mehr öffnen. Lesbar daneben legt
//! die App selbst ab, was sie zum Suchen braucht (`t-<kennung>`: Name, Tags,
//! Farbe, Symbol und den Rechnernamen des Links).
//!
//! Lesbar bekommt die Seite ein Geheimnis nur auf ausdrücklichen Wunsch
//! („Anzeigen“, um es zu ändern). Öffnen und Kopieren erledigt der Browser:
//! Der Link geht in einem neuen Tab auf – `{token}` darin wird durch den Token
//! ersetzt –, der Token kommt in die Zwischenablage (für Zwischenablage-
//! Verwalter verborgen) und ist nach 90 Sekunden wieder daraus verschwunden.
//!
//! Touch ID: Öffnen und Kopieren fragen wie das Ausfüllen von Passwörtern
//! (derselbe Schalter), Anzeigen fragt immer. Eine Freigabe gilt einige
//! Minuten – wie in der Passwort-Verwaltung.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tao::window::WindowId;

use crate::app::{App, TabId, UserEvent};
use crate::logins::{AuthThen, Gate};
use crate::native;
use crate::store::RecordPut;
use crate::vault::VaultError;

/// Die App, der die Tokens gehören.
pub const APP: &str = "tokens";
/// Längster Token und längster Link (Bytes). Zusammen gehen sie ohnehin nur
/// durch den Kanal der Seiten, wenn sie unter 4 KB bleiben.
pub const TOKEN_MAX: usize = 3000;
pub const URL_MAX: usize = 2000;
/// Längste Kennung eines Eintrags – mit „s-“ davor noch eine gültige Karteikarte.
const ID_MAX: usize = crate::apps::RECORD_ID_MAX - 2;
/// An dieser Stelle im Link steht beim Öffnen der Token.
const PLACEHOLDER: &str = "{token}";

/// Was die App mit einem Eintrag vorhat.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Use {
    /// Den Link in einem neuen Tab öffnen.
    Open,
    /// Den Token in die Zwischenablage legen.
    Copy,
    /// Token und Link lesbar an die Seite geben – zum Ändern.
    Reveal,
}

/// Eine Bitte der App, gelesen und geprüft.
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Verschlüsselt ablegen. `None`: diesen Teil lassen, wie er ist.
    Seal { id: String, token: Option<String>, url: Option<String> },
    Use { id: String, how: Use },
    Bad,
}

/// Das Geheimnis eines Eintrags – so, wie es verschlüsselt wird.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Secret {
    #[serde(default, rename = "t")]
    pub token: String,
    #[serde(default, rename = "u")]
    pub url: String,
}

/// Liest die Bitte der App (`{action, id, …}`, `ui/apps.js` → `token`).
pub fn action(input: &str) -> Action {
    let Ok(value) = serde_json::from_str::<Value>(input) else {
        return Action::Bad;
    };
    let Some(id) = value.get("id").and_then(Value::as_str).and_then(entry_id) else {
        return Action::Bad;
    };
    // Ein Teil des Geheimnisses: fehlt er (oder ist er null), bleibt er, wie er ist.
    let part = |name: &str, max: usize| -> Result<Option<String>, ()> {
        match value.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) if text.len() <= max => Ok(Some(text.trim().to_string())),
            Some(_) => Err(()),
        }
    };
    match value.get("action").and_then(Value::as_str) {
        Some("seal") => match (part("token", TOKEN_MAX), part("url", URL_MAX)) {
            (Ok(token), Ok(url)) => Action::Seal { id, token, url },
            _ => Action::Bad,
        },
        Some("open") => Action::Use { id, how: Use::Open },
        Some("copy") => Action::Use { id, how: Use::Copy },
        Some("reveal") => Action::Use { id, how: Use::Reveal },
        _ => Action::Bad,
    }
}

/// Die Kennung eines Eintrags: kurz und nur aus harmlosen Zeichen.
fn entry_id(id: &str) -> Option<String> {
    let plain = !id.is_empty() && id.len() <= ID_MAX && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    plain.then(|| id.to_string())
}

fn secret_id(id: &str) -> String {
    format!("s-{id}")
}

/// Der Link, wie er abgelegt wird: eine http- oder https-Adresse mit Rechner;
/// ohne Schema gilt https. `{token}` darf darin stehen. Leer bleibt leer (kein
/// Link); `None`: keine brauchbare Adresse.
pub fn clean_url(input: &str) -> Option<String> {
    let text = input.trim();
    if text.is_empty() {
        return Some(String::new());
    }
    if text.len() > URL_MAX || text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let full = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
    let parsed = url::Url::parse(&full.replace(PLACEHOLDER, "x")).ok()?;
    let fine = matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some_and(|host| !host.is_empty());
    fine.then_some(full)
}

/// Der Rechnername eines Links – lesbar neben dem Eintrag, zum Anzeigen und Suchen.
pub fn host_of(url: &str) -> String {
    url::Url::parse(&url.replace(PLACEHOLDER, "x"))
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.trim_start_matches("www.").to_string()))
        .unwrap_or_default()
}

/// Der Link zum Öffnen: `{token}` durch den Token ersetzt (für eine Adresse
/// verpackt). `None`: kein Link oder keine http(s)-Adresse.
pub fn link(secret: &Secret) -> Option<String> {
    if secret.url.is_empty() {
        return None;
    }
    let filled = secret.url.replace(PLACEHOLDER, &encode(&secret.token));
    let parsed = url::Url::parse(&filled).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| parsed.to_string())
}

/// Verpackt Text für eine Adresse: alles außer A–Z, a–z, 0–9 und „-._~“ als %XX.
fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 || !text.is_ascii() {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// Was die Seite über einen Fehler des Tresors erfährt.
fn state_of(error: &VaultError) -> &'static str {
    match error {
        VaultError::NoKey | VaultError::Damaged => "unreadable",
        VaultError::KeyLost => "keylost",
        VaultError::Denied(_) => "keychain",
        VaultError::Other(_) => "failed",
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs())
}

impl App {
    /// Eine Bitte der Token-App (`apps::Op::Token`) – nie aus einem privaten
    /// Fenster (das prüft `pages.rs`).
    pub fn token_call(&mut self, window: WindowId, tab: TabId, n: u32, input: &str) {
        match action(input) {
            Action::Bad => self.app_reply(window, tab, APP, n, json!({ "state": "invalid" })),
            Action::Seal { id, token, url } => {
                let answer = self.seal_entry(&id, token, url);
                self.app_reply(window, tab, APP, n, answer);
            }
            Action::Use { id, how } => {
                // Öffnen und Kopieren wie das Ausfüllen von Passwörtern; Anzeigen fragt immer.
                if how != Use::Reveal && self.vault.fill_without_auth() {
                    self.token_now(window, tab, n, &id, how);
                } else {
                    // Bis Touch ID beantwortet ist: „fragt“ – die Seite wartet so lange.
                    self.app_reply(window, tab, APP, n, json!({ "state": "auth" }));
                    let reason = if how == Use::Reveal { "tok_reason_show" } else { "tok_reason_use" };
                    self.with_auth(AuthThen::Token { window, tab, n, id, how }, reason, Gate::Panel);
                }
            }
        }
    }

    /// Nach bestandener Abfrage (oder ohne sie): öffnen, kopieren, anzeigen.
    pub fn token_now(&mut self, window: WindowId, tab: TabId, n: u32, id: &str, how: Use) {
        let answer = match self.open_entry(id) {
            Err(state) => json!({ "state": state }),
            Ok(secret) => match how {
                Use::Open => match link(&secret) {
                    Some(url) => {
                        self.new_tab(window, Some(url), true, Some(tab));
                        self.focus_content(window);
                        json!({ "state": "ok" })
                    }
                    None => json!({ "state": "no_url" }),
                },
                Use::Copy if secret.token.is_empty() => json!({ "state": "no_token" }),
                Use::Copy => {
                    self.copy_secret(&secret.token);
                    json!({ "state": "ok" })
                }
                Use::Reveal => json!({ "state": "ok", "token": secret.token, "url": secret.url }),
            },
        };
        self.app_reply(window, tab, APP, n, answer);
    }

    /// Touch ID wurde nicht bestanden: Die Seite wartet auf eine Antwort.
    pub fn token_denied(&mut self, window: WindowId, tab: TabId, n: u32) {
        self.app_reply(window, tab, APP, n, json!({ "state": "denied" }));
    }

    /// Legt den Token in die Zwischenablage – nach 90 Sekunden ist sie wieder
    /// leer, wenn inzwischen nichts anderes hineinkam (wie bei Passwörtern).
    fn copy_secret(&mut self, text: &str) {
        let count = native::copy_text(text, true);
        self.clipboard_count = Some(count);
        let proxy = self.proxy.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(crate::logins::CLIPBOARD_SECONDS));
            let _ = proxy.send_event(UserEvent::ClipboardExpire(count));
        });
    }

    /// Entschlüsselt das Geheimnis eines Eintrags. `Err`: warum nicht – so,
    /// wie die Seite es erfährt.
    fn open_entry(&mut self, id: &str) -> Result<Secret, &'static str> {
        let data = match self.store.app_record(APP, &secret_id(id)) {
            Ok(Some(data)) => data,
            Ok(None) => return Err("missing"),
            Err(()) => return Err("failed"),
        };
        let blob = serde_json::from_str::<Value>(&data)
            .ok()
            .and_then(|value| value.get("s").and_then(Value::as_str).and_then(unhex))
            .ok_or("unreadable")?;
        let plain = self.vault.open_token(id, &blob).map_err(|error| state_of(&error))?;
        serde_json::from_str::<Secret>(&plain).map_err(|_| "unreadable")
    }

    /// Verschlüsselt Token und Link eines Eintrags und legt sie ab. Was die
    /// Seite nicht mitschickt, bleibt, wie es war. Die Antwort nennt, was die
    /// Seite lesbar daneben ablegen darf: Rechnername, ob Token, ob Link.
    fn seal_entry(&mut self, id: &str, token: Option<String>, url: Option<String>) -> Value {
        let url = match url.as_deref().map(clean_url) {
            None => None,
            Some(Some(url)) => Some(url),
            Some(None) => return json!({ "state": "bad_url" }),
        };
        let mut secret = Secret::default();
        if token.is_none() || url.is_none() {
            match self.store.app_record(APP, &secret_id(id)) {
                Ok(None) => {}
                Ok(Some(_)) => match self.open_entry(id) {
                    Ok(old) => secret = old,
                    // Was behalten werden soll, lässt sich nicht lesen – dann
                    // lieber nichts schreiben als die Hälfte verlieren.
                    Err(state) => return json!({ "state": state }),
                },
                Err(()) => return json!({ "state": "failed" }),
            }
        }
        if let Some(token) = token {
            secret.token = token;
        }
        if let Some(url) = url {
            secret.url = url;
        }
        if secret.token.is_empty() && secret.url.is_empty() {
            return json!({ "state": "empty" });
        }
        // Ein neuer Schlüssel darf nur entstehen, wenn noch nichts damit
        // verschlüsselt ist – weder Passwörter noch Tokens.
        let fresh = self.store.login_count() == 0 && !self.store.has_app_records_from(APP, "s-");
        let Ok(plain) = serde_json::to_string(&secret) else {
            return json!({ "state": "failed" });
        };
        let blob = match self.vault.seal_token(id, &plain, fresh) {
            Ok(blob) => blob,
            Err(error) => return json!({ "state": state_of(&error) }),
        };
        let data = json!({ "v": 1, "s": hex(&blob), "at": now_secs() }).to_string();
        let limit = crate::apps::by_id(APP).map_or(0, |app| app.records);
        match self.store.put_app_record(APP, &secret_id(id), &data, limit) {
            RecordPut::Stored => json!({
                "state": "ok",
                "host": host_of(&secret.url),
                "hasToken": !secret.token.is_empty(),
                "hasUrl": !secret.url.is_empty(),
            }),
            RecordPut::Full => json!({ "state": "full" }),
            RecordPut::Failed => json!({ "state": "failed" }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitten_der_app() {
        assert_eq!(
            action(r#"{"action":"seal","id":"k1a","token":"  sk-123\n","url":"lab.example/demo"}"#),
            Action::Seal { id: "k1a".into(), token: Some("sk-123".into()), url: Some("lab.example/demo".into()) }
        );
        // Fehlt ein Teil oder ist er null, bleibt er, wie er ist.
        assert_eq!(action(r#"{"action":"seal","id":"k1","url":null}"#), Action::Seal { id: "k1".into(), token: None, url: None });
        assert_eq!(action(r#"{"action":"seal","id":"k1","token":""}"#), Action::Seal { id: "k1".into(), token: Some(String::new()), url: None });
        assert_eq!(action(r#"{"action":"open","id":"k1"}"#), Action::Use { id: "k1".into(), how: Use::Open });
        assert_eq!(action(r#"{"action":"copy","id":"k1"}"#), Action::Use { id: "k1".into(), how: Use::Copy });
        assert_eq!(action(r#"{"action":"reveal","id":"k1"}"#), Action::Use { id: "k1".into(), how: Use::Reveal });
        // Unbekannt, ohne oder mit krummer Kennung, falsche Art, zu lang.
        let long_id = "a".repeat(ID_MAX + 1);
        let long_token = "x".repeat(TOKEN_MAX + 1);
        let long_url = "x".repeat(URL_MAX + 1);
        for input in [
            r#"{"action":"delete","id":"k1"}"#.to_string(),
            r#"{"action":"open"}"#.to_string(),
            r#"{"action":"open","id":""}"#.to_string(),
            r#"{"action":"open","id":"../k"}"#.to_string(),
            r#"{"action":"open","id":7}"#.to_string(),
            json!({ "action": "open", "id": long_id }).to_string(),
            r#"{"action":"seal","id":"k1","token":7}"#.to_string(),
            json!({ "action": "seal", "id": "k1", "token": long_token }).to_string(),
            json!({ "action": "seal", "id": "k1", "url": long_url }).to_string(),
            "kein json".to_string(),
        ] {
            assert_eq!(action(&input), Action::Bad, "{input}");
        }
        // Die längste Kennung bleibt mit „s-“ davor eine gültige Karteikarte.
        assert_eq!(secret_id(&"a".repeat(ID_MAX)).len(), crate::apps::RECORD_ID_MAX);
    }

    #[test]
    fn links_werden_geprueft_und_gefuellt() {
        assert_eq!(clean_url("").as_deref(), Some(""));
        assert_eq!(clean_url("  ").as_deref(), Some(""));
        assert_eq!(clean_url("lab.example/demo").as_deref(), Some("https://lab.example/demo"));
        assert_eq!(clean_url("http://localhost:8081/?t={token}").as_deref(), Some("http://localhost:8081/?t={token}"));
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "zunder://app-tokens/", "ftp://a.example", "https://", "a b.example", "https://a.example/a\nb"] {
            assert_eq!(clean_url(bad), None, "{bad}");
        }
        assert_eq!(host_of("https://www.lab.example/demo?t={token}"), "lab.example");
        assert_eq!(host_of(""), "");
        // `{token}` wird ersetzt – verpackt, damit der Token die Adresse nicht verbiegt.
        let secret = Secret { token: "a b/c+d=&x".into(), url: "https://lab.example/login?token={token}".into() };
        assert_eq!(link(&secret).as_deref(), Some("https://lab.example/login?token=a%20b%2Fc%2Bd%3D%26x"));
        let plain = Secret { token: "eyJ.abc-_".into(), url: "https://lab.example/s/{token}".into() };
        assert_eq!(link(&plain).as_deref(), Some("https://lab.example/s/eyJ.abc-_"));
        // Ohne Platzhalter geht der Link auf, wie er ist; ohne Link gibt es nichts zu öffnen.
        let fixed = Secret { token: "t".into(), url: "https://lab.example/demo".into() };
        assert_eq!(link(&fixed).as_deref(), Some("https://lab.example/demo"));
        assert_eq!(link(&Secret { token: "t".into(), url: String::new() }), None);
    }

    #[test]
    fn verschluesseltes_hin_und_zurueck() {
        let bytes = [0u8, 1, 15, 16, 171, 255];
        assert_eq!(hex(&bytes), "00010f10abff");
        assert_eq!(unhex("00010f10abff").unwrap(), bytes);
        assert_eq!(unhex("00010F10ABFF").unwrap(), bytes);
        for bad in ["0", "zz", "0g", "äö"] {
            assert_eq!(unhex(bad), None, "{bad}");
        }
        let secret = Secret { token: "sk-1".into(), url: "https://a.example".into() };
        let text = serde_json::to_string(&secret).unwrap();
        assert_eq!(text, r#"{"t":"sk-1","u":"https://a.example"}"#);
        assert_eq!(serde_json::from_str::<Secret>(&text).unwrap(), secret);
        assert_eq!(serde_json::from_str::<Secret>("{}").unwrap(), Secret::default());
    }
}
