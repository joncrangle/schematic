use std::collections::HashMap;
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

/// One bulletin and the routes that tell it from another of the same name.
fn read(row: &Value) -> Option<(String, String, Value)> {
    let row = Row::deserialize(row).ok()?.sb;
    let name = trimmed(Some(&row.nm))?;
    let title = trimmed(row.sbj.as_deref()).unwrap_or(name);
    let description = trimmed(row.dtl.as_deref())
        .or_else(|| trimmed(row.brf.as_deref()))
        .unwrap_or(title);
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
    let mut routes: Vec<&str> = named.iter().flatten().copied().collect();
    routes.sort_unstable();
    routes.dedup();
    let routes = routes.join(",");
    let mut alert = json!({
        "id": name,
        "title": title,
        "description": description,
        "category": "service",
        "effect": effect,
        "stopScoped": false,
    });
    // An entry naming no route, such as a stop, leaves the bulletin network-wide.
    if let Some(every) = named.into_iter().collect::<Option<Vec<_>>>() {
        let mut unique: Vec<&str> = Vec::new();
        for route in every {
            if !unique.contains(&route) {
                unique.push(route);
            }
        }
        if !unique.is_empty() {
            alert["routes"] = json!(unique);
        }
    }
    Some((name.to_string(), routes, alert))
}

/// A name listed more than once also takes its routes, and a count where those match too.
fn identify(bulletins: Vec<(String, String, Value)>) -> Vec<Value> {
    let mut listed: HashMap<String, usize> = HashMap::new();
    for (name, ..) in &bulletins {
        *listed.entry(name.clone()).or_default() += 1;
    }
    let mut taken: HashMap<String, usize> = HashMap::new();
    bulletins
        .into_iter()
        .map(|(name, routes, mut alert)| {
            if listed[&name] > 1 {
                let key = format!("{name}|{routes}");
                let count = taken.entry(key.clone()).or_default();
                *count += 1;
                alert["id"] = json!(if *count == 1 {
                    key
                } else {
                    format!("{key}|{count}")
                });
            }
            alert
        })
        .collect()
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let rows = payload.as_array().ok_or_else(invalid)?;
    let alerts: Vec<_> = rows.iter().filter_map(read).collect();
    let unread = rows.len() - alerts.len();
    if unread > 0 && unread == rows.len() {
        return Err(invalid());
    }
    Ok(json!({"alerts": identify(alerts), "partial": unread > 0}))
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
        let edited = normalize(&json!([contract["edited"]])).unwrap();
        assert_eq!(
            edited["alerts"][0]["id"],
            contract["output"]["alerts"][0]["id"]
        );
        assert!(normalize(&json!({"bustime-response": {}})).is_err());
    }
}
