//! Twin of the Core normalizer for alerts that flag the routes and stops without service.
use super::{generic_json::token, strip_html::is_js_space};
use serde_json::{Value, json};
use std::{io, sync::LazyLock};

const CATEGORY: &str = "flagged-service-alerts";

fn pattern(source: &str) -> regex::Regex {
    regex::Regex::new(source).unwrap()
}
static EQUIPMENT: LazyLock<regex::Regex> =
    LazyLock::new(|| pattern(r"(?i-u)\b(?:elevator|escalator)s?\b"));
static STOP: LazyLock<regex::Regex> =
    LazyLock::new(|| pattern(r"(?i-u)\b(?:stop|station|platform)s?\b"));
/// Wording that loses more than a lift or a stop, whatever else the notice names.
static LINE_LOSS: LazyLock<regex::Regex> = LazyLock::new(|| {
    pattern(concat!(
        r"(?i-u)\b(?:suspend|cancel|disrupt)|\bshuttles?\b|\bservice between\b",
        r"|\bservice (?:to|at) (?:all|any)\b",
        r"|\bno (?:[a-z0-9]+ ){0,3}(?:trains|buses|trips)\b|\bno (?:[a-z0-9]+ ){1,3}service\b",
        r"|\b(?:line|station|platform)s? (?:is |are |will be )?(?:temporarily )?closed\b",
    ))
});

fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim_matches(is_js_space).to_owned(),
        Value::Number(_) => token(value),
        _ => String::new(),
    }
}
/// A whole epoch-millisecond bound: none when unstated, an error when unreadable.
fn bound(value: &Value) -> Result<Option<i64>, ()> {
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_f64()
        .filter(|epoch| epoch.fract() == 0.0 && (1e12..1e13).contains(epoch))
        .map(|epoch| Some(epoch as i64))
        .ok_or(())
}

#[derive(Default)]
struct Selectors {
    all: Vec<String>,
    closed: Vec<String>,
    unreadable: bool,
}
impl Selectors {
    fn read(value: &Value) -> Self {
        let mut read = Self {
            unreadable: !value.is_null() && !value.is_array(),
            ..Self::default()
        };
        for entry in value.as_array().map_or(&[][..], Vec::as_slice) {
            let id = text(&entry["id"]);
            if id.is_empty() {
                read.unreadable = true;
                continue;
            }
            if entry["no_service_flag"] == true && !read.closed.contains(&id) {
                read.closed.push(id.clone());
            }
            if !read.all.contains(&id) {
                read.all.push(id);
            }
        }
        read
    }
    fn others(&self) -> Vec<String> {
        self.all
            .iter()
            .filter(|id| !self.closed.contains(id))
            .cloned()
            .collect()
    }
}

struct Part<'a> {
    suffix: &'a str,
    effect: &'a str,
    kind: &'a str,
    routes: &'a [String],
    stops: &'a [String],
    route_wide: bool,
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    // A refused request answers with an error and no list.
    let items = payload["resultSet"]["alert"]
        .as_array()
        .ok_or_else(|| io::Error::other("Unrecognized flagged alert list"))?;
    // Nothing in the format tells a quiet board from a broken export.
    let mut partial = items.is_empty();
    let mut alerts = Vec::new();
    for item in items {
        let description = text(&item["desc"]);
        let mut title = text(&item["header_text"]);
        if title.is_empty() {
            title = description
                .split('\n')
                .next()
                .unwrap_or_default()
                .trim_matches(is_js_space)
                .to_owned();
        }
        // One bad record must not hide the others.
        if title.is_empty() {
            partial = true;
            continue;
        }
        let routes = Selectors::read(&item["route"]);
        let stops = Selectors::read(&item["location"]);
        let wording = format!("{title}\n{description}");
        let system_wide = item["system_wide_flag"] == true;
        let loses_line = LINE_LOSS.is_match(&wording);
        let equipment = !system_wide
            && routes.closed.is_empty()
            && stops.closed.is_empty()
            && !loses_line
            && EQUIPMENT.is_match(&wording);
        // A listed stop bounds the notice only when its wording is about stops.
        let about_stops = !loses_line && STOP.is_match(&wording);
        let mut window = json!({});
        let unreadable = match (bound(&item["begin"]), bound(&item["end"])) {
            (Ok(start), Ok(end)) if start.is_none() || end.is_none() || end > start => {
                for (key, value) in [("start", start), ("end", end)] {
                    if let Some(date) = value.and_then(chrono::DateTime::from_timestamp_millis) {
                        window[key] =
                            json!(date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                    }
                }
                false
            }
            _ => true,
        };
        // A period or selector this reader can't trust leaves the notice wide and current.
        partial |= unreadable || routes.unreadable || stops.unreadable;
        let id = text(&item["id"]);
        let mut add = |part: Part| {
            let mut targets = Vec::new();
            if part.route_wide || part.stops.is_empty() {
                targets.extend(part.routes.iter().map(|route| json!({ "routeId": route })));
            }
            targets.extend(part.stops.iter().map(|stop| json!({ "stopId": stop })));
            let mut alert = json!({
                "title": title,
                "effect": part.effect,
                "category": format!("{CATEGORY}-{}", part.kind),
                "routes": part.routes,
                "targets": targets,
                "activePeriod": window,
            });
            if !id.is_empty() {
                alert["id"] = json!(format!("{id}{}", part.suffix));
                // One notice can become several parts, and a rider reached by two gets one push.
                alert["incidentIdentity"] =
                    json!({ "namespace": CATEGORY, "value": format!("{id} {title}") });
            }
            if !description.is_empty() {
                alert["description"] = json!(description);
            }
            if part.route_wide {
                alert["stopScoped"] = json!(false);
            }
            if part.kind == "system" {
                alert["agencyWide"] = json!(true);
            }
            alerts.push(alert);
        };
        let whole = Part {
            suffix: "",
            effect: "UNKNOWN_EFFECT",
            kind: "routes",
            routes: &routes.all,
            stops: &stops.all,
            route_wide: false,
        };
        let bound_to_stops = about_stops && !stops.all.is_empty();
        let closes_own_stops = bound_to_stops && !system_wide && routes.closed.is_empty();
        if system_wide {
            add(Part {
                kind: "system",
                routes: &[],
                stops: &[],
                ..whole
            });
        } else if equipment {
            add(Part {
                effect: "ACCESSIBILITY_ISSUE",
                kind: "equipment",
                ..whole
            });
        } else if !routes.closed.is_empty() {
            add(Part {
                effect: "NO_SERVICE",
                routes: &routes.closed,
                stops: &[],
                route_wide: true,
                ..whole
            });
            let others = routes.others();
            if !others.is_empty() {
                add(Part {
                    suffix: ":others",
                    routes: &others,
                    stops: &[],
                    ..whole
                });
            }
        } else if bound_to_stops {
            let others = stops.others();
            if !stops.closed.is_empty() {
                add(Part {
                    effect: "NO_SERVICE",
                    kind: "stops",
                    stops: &stops.closed,
                    ..whole
                });
            }
            if !others.is_empty() {
                add(Part {
                    suffix: if stops.closed.is_empty() {
                        ""
                    } else {
                        ":others"
                    },
                    kind: "stops",
                    stops: &others,
                    ..whole
                });
            }
        } else {
            add(Part {
                // Riders see the stop only in the wording, so rules can rate it below a lost route.
                kind: if routes.all.is_empty() && stops.all.is_empty() {
                    "unrouted"
                } else if about_stops {
                    "unlisted-stops"
                } else {
                    "routes"
                },
                route_wide: !stops.all.is_empty(),
                ..whole
            });
        }
        // A flagged stop is shut whatever else the notice says, and other routes may serve it.
        if !stops.closed.is_empty() && !closes_own_stops {
            add(Part {
                suffix: ":stops",
                effect: "NO_SERVICE",
                kind: "stops",
                stops: &stops.closed,
                ..whole
            });
        }
    }
    if alerts.is_empty() && !items.is_empty() {
        return Err(io::Error::other("No readable flagged alert"));
    }
    Ok(json!({"alerts":alerts,"partial":partial}))
}
