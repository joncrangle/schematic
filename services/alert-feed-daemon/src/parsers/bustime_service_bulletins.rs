use std::io;

use serde::Deserialize;
use serde_json::{Value, json};

use super::strip_html::is_js_space;

#[derive(Deserialize)]
struct Row {
    sb: Bulletin,
}

#[derive(Deserialize)]
struct Bulletin {
    nm: String,
    sbj: Option<String>,
    dtl: Option<String>,
    brf: Option<String>,
    efct: Option<String>,
    r#mod: Option<String>,
    srvc: Vec<Service>,
}

#[derive(Deserialize)]
struct Service {
    rt: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Unreadable service bulletins")
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value
        .map(|text| text.trim_matches(is_js_space))
        .filter(|text| !text.is_empty())
}

fn read(row: &Value) -> Option<Value> {
    let row = Row::deserialize(row).ok()?.sb;
    let name = trimmed(Some(&row.nm))?;
    let title = trimmed(row.sbj.as_deref()).unwrap_or(name);
    let description = trimmed(row.dtl.as_deref())
        .or_else(|| trimmed(row.brf.as_deref()))
        .unwrap_or(title);
    let modified = trimmed(row.r#mod.as_deref()).unwrap_or("");
    let effect = if trimmed(row.efct.as_deref()) == Some("Detour") {
        "DETOUR"
    } else {
        "UNKNOWN_EFFECT"
    };
    let named: Vec<_> = row
        .srvc
        .iter()
        .map(|service| trimmed(service.rt.as_deref()))
        .collect();
    let mut alert = json!({
        "id": format!("{name}|{modified}"),
        "title": title,
        "description": description,
        "category": "service",
        "effect": effect,
        "stopScoped": false,
    });
    // An entry naming no route, such as a stop, leaves the bulletin network-wide.
    if let Some(routes) = named.into_iter().collect::<Option<Vec<_>>>() {
        let mut unique: Vec<&str> = Vec::new();
        for route in routes {
            if !unique.contains(&route) {
                unique.push(route);
            }
        }
        if !unique.is_empty() {
            alert["routes"] = json!(unique);
        }
    }
    Some(alert)
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let rows = payload.as_array().ok_or_else(invalid)?;
    let alerts: Vec<_> = rows.iter().filter_map(read).collect();
    let unread = rows.len() - alerts.len();
    if unread > 0 && unread == rows.len() {
        return Err(invalid());
    }
    Ok(json!({"alerts": alerts, "partial": unread > 0}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/bustime-service-bulletins/contract.json"
        ))
        .unwrap();
        assert_eq!(normalize(&contract["input"]).unwrap(), contract["output"]);
        assert!(normalize(&json!({"bustime-response": {}})).is_err());
    }
}
