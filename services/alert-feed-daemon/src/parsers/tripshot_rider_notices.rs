//! Twin of the Core TripShot rider notice normalizer.
use super::strip_html::is_js_space;
use serde_json::{Value, json};
use std::io;

fn invalid() -> io::Error {
    io::Error::other("Invalid TripShot rider notices")
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let notices = payload
        .get("riderNotices")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut alerts = Vec::new();
    for notice in notices {
        let field = |key: &str| notice.get(key).and_then(Value::as_str).ok_or_else(invalid);
        let id = field("riderNoticeId")?.trim_matches(is_js_space);
        let lines: Vec<&str> = field("message")?
            .split('\n')
            .map(|line| line.trim_matches(is_js_space))
            .filter(|line| !line.is_empty())
            .collect();
        let Some((title, rest)) = lines.split_first() else {
            return Err(invalid());
        };
        if id.is_empty() {
            return Err(invalid());
        }
        // Stop numbers in the prose are trip-relative, so they never scope a notice to a station.
        let mut alert = json!({"id":id,"title":title,"effect":"UNKNOWN_EFFECT","stopScoped":false});
        if !rest.is_empty() {
            alert["description"] = json!(rest.join("\n"));
        }
        alerts.push(alert);
    }
    // The rider app renders this list alone, so an empty array is a quiet board.
    Ok(json!({"alerts":alerts,"partial":false}))
}
