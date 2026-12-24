//! Twin of `noticeListParser.ts` for JSON notice lists whose fields the registry names.
use super::named_routes::{named_routes, routes_of_labels};
use super::news_flash_notices::rfc3339;
use super::strip_html::{collapse_line, is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{Datelike, NaiveDate, TimeZone};
use regex::{Captures, Regex};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
    sync::LazyLock,
};

const CATEGORY: &str = "notice-list";
const PAGE_LIMIT: usize = 8 * 1024 * 1024;
/// `No service` is left out, because a list that names no stops posts stop closures under it.
const EFFECTS: [&str; 5] = [
    "DETOUR",
    "MODIFIED_SERVICE",
    "REDUCED_SERVICE",
    "STOP_MOVED",
    "ACCESSIBILITY_ISSUE",
];
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const MONTH_DAY: &str = r"([a-z]{3})[a-z]*\.? ([0-9]{1,2})(?:,? ([0-9]{4}))?";
const TIME: &str = r"([0-9]{1,2}):([0-9]{2}) ?([ap])\.?m\.?";

static FROM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        "(?i)^from {MONTH_DAY}(?:,? {TIME})?(?: (?:to|until|through) (?:{MONTH_DAY}|([0-9]{{1,2}}))(?:,? {TIME})?)?$"
    ))
    .unwrap()
});
static ON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        "(?i)^on {MONTH_DAY}(?:,? from {TIME} (?:to|until) {TIME})?$"
    ))
    .unwrap()
});
static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^([0-9]{4})([0-9]{2})([0-9]{2})(?: ([0-9]{2}):([0-9]{2}))?$").unwrap()
});
static PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$").unwrap());
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Za-z0-9_]+$").unwrap());
static VARIABLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^[A-Za-z_][A-Za-z0-9_]*$").unwrap());
static HTML_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Za-z0-9_-]+$").unwrap());
static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Za-z0-9_-]{1,64}$").unwrap());
static HOST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9-]+(?:\.[a-z0-9-]+)+$").unwrap());

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListRequest {
    pub variable: String,
    pub action: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operator {
    pub field: String,
    pub ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Routes {
    pub items: String,
    pub label: Option<String>,
    pub direction: Option<String>,
    pub operator: Option<Operator>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub enum DefaultEffect {
    #[serde(rename = "DETOUR")]
    Detour,
}

/// Where a page's notice list keeps each fact. Every value is a field name or a dotted path.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NoticeList {
    pub script: Option<String>,
    pub request: Option<ListRequest>,
    /// Absent when the response is itself the list.
    pub items: Option<String>,
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub routes: Option<Routes>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub range: Option<String>,
    pub effect: Option<String>,
    pub default_effect: Option<DefaultEffect>,
    pub link: Option<String>,
    #[serde(default)]
    pub omit_link_hosts: Vec<String>,
    #[serde(default)]
    pub omit_prefixes: Vec<String>,
    pub details_url: Option<String>,
}

impl NoticeList {
    /// Rejects names the TypeScript manifest schema would reject.
    pub fn is_valid(&self) -> bool {
        let routes = self.routes.as_ref();
        let paths = [
            self.items.as_ref(),
            Some(&self.id),
            Some(&self.title),
            self.description.as_ref(),
            self.start.as_ref(),
            self.end.as_ref(),
            self.range.as_ref(),
            self.effect.as_ref(),
            self.link.as_ref(),
            routes.map(|routes| &routes.items),
            routes.and_then(|routes| routes.label.as_ref()),
            routes.and_then(|routes| routes.direction.as_ref()),
            routes.and_then(|routes| routes.operator.as_ref().map(|operator| &operator.field)),
        ];
        paths.into_iter().flatten().all(|path| PATH.is_match(path))
            && self.script.as_ref().is_none_or(|id| HTML_ID.is_match(id))
            && self.request.as_ref().is_none_or(|request| {
                VARIABLE.is_match(&request.variable) && NAME.is_match(&request.action)
            })
            && routes
                .and_then(|routes| routes.operator.as_ref())
                .is_none_or(|operator| {
                    !operator.ids.is_empty() && operator.ids.iter().all(|id| !id.trim().is_empty())
                })
            && self.omit_link_hosts.iter().all(|host| HOST.is_match(host))
            && self
                .omit_prefixes
                .iter()
                .all(|prefix| !prefix.trim().is_empty())
            && self
                .details_url
                .as_ref()
                .is_none_or(|url| web_link(url).is_some())
    }
}

type RouteNames = BTreeMap<String, Vec<String>>;

fn invalid(message: &'static str) -> io::Error {
    io::Error::other(message)
}

fn at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.')
        .try_fold(value, |node, key| node.as_object()?.get(key))
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim_matches(is_js_space).to_owned(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}

fn line(value: Option<&Value>) -> String {
    collapse_line(&strip_html(&text(value)).replace('\n', " "))
}

fn web_link(value: &str) -> Option<reqwest::Url> {
    let link = reqwest::Url::parse(value).ok()?;
    matches!(link.scheme(), "http" | "https").then_some(link)
}

type Day = (i32, u32, u32);

fn local((year, month, day): Day, hour: u32, minute: u32, zone: Zone) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    zone.from_local_datetime(&date.and_hms_opt(hour, minute, 0)?)
        .earliest()
        .map(|instant| instant.timestamp_millis())
}

/// An end without a time lasts through its day.
fn midnight((year, month, day): Day, is_end: bool, zone: Zone) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let date = if is_end { date.succ_opt()? } else { date };
    local((date.year(), date.month(), date.day()), 0, 0, zone)
}

fn number(parts: &Captures<'_>, index: usize) -> Option<u32> {
    parts.get(index)?.as_str().parse().ok()
}

/// Reads the hour, minute and half of a day that start at one group.
fn bound(day: Day, parts: &Captures<'_>, clock: usize, is_end: bool, zone: Zone) -> Option<i64> {
    let Some(hour) = number(parts, clock) else {
        return midnight(day, is_end, zone);
    };
    if !(1..=12).contains(&hour) {
        return None;
    }
    let afternoon = if parts[clock + 2].eq_ignore_ascii_case("p") {
        12
    } else {
        0
    };
    local(day, hour % 12 + afternoon, number(parts, clock + 1)?, zone)
}

fn month_of(name: &str) -> u32 {
    let name = name.to_lowercase();
    MONTHS
        .iter()
        .position(|month| *month == name)
        .map_or(0, |index| index as u32 + 1)
}

/// Publishers leave out the current year, so a year is only guessed as this one or its neighbour.
fn worded_range(value: &str, now: i64, zone: Zone) -> (Option<i64>, Option<i64>) {
    let Some(this_year) = chrono::DateTime::from_timestamp_millis(now)
        .map(|instant| instant.with_timezone(&zone).year())
    else {
        return (None, None);
    };
    let year_at = |parts: &Captures<'_>, index| number(parts, index).map(|year| year as i32);
    if let Some(on) = ON.captures(value) {
        let day = (
            year_at(&on, 3).unwrap_or(this_year),
            month_of(&on[1]),
            number(&on, 2).unwrap_or(0),
        );
        return (
            bound(day, &on, 4, false, zone),
            bound(day, &on, 7, true, zone),
        );
    }
    let Some(from) = FROM.captures(value) else {
        return (None, None);
    };
    let first = (month_of(&from[1]), number(&from, 2).unwrap_or(0));
    let start_year = year_at(&from, 3);
    let Some(end_day) = number(&from, 8).or_else(|| number(&from, 10)) else {
        let day = (start_year.unwrap_or(this_year), first.0, first.1);
        return (bound(day, &from, 4, false, zone), None);
    };
    let last = (
        from.get(7)
            .map_or(first.0, |month| month_of(month.as_str())),
        end_day,
    );
    let wraps = i32::from(last < first);
    let last_year = year_at(&from, 9);
    let year = start_year.unwrap_or_else(|| last_year.map_or(this_year, |year| year - wraps));
    let end_year = last_year.unwrap_or(year + wraps);
    (
        bound((year, first.0, first.1), &from, 4, false, zone),
        bound((end_year, last.0, last.1), &from, 11, true, zone),
    )
}

fn stamp(value: &str, is_end: bool, zone: Zone) -> Option<i64> {
    let parts = STAMP.captures(value)?;
    let day = (
        number(&parts, 1)? as i32,
        number(&parts, 2)?,
        number(&parts, 3)?,
    );
    match number(&parts, 4) {
        None => midnight(day, is_end, zone),
        Some(hour) => local(day, hour, number(&parts, 5)?, zone),
    }
}

/// A bound this reader can't trust is left open, so the notice applies now.
fn period(item: &Value, list: &NoticeList, now: i64, zone: Zone) -> (i64, Option<i64>) {
    let (start, end) = match &list.range {
        Some(range) => worded_range(&line(at(item, range)), now, zone),
        None => {
            let read = |path: &Option<String>, is_end| {
                stamp(&line(at(item, path.as_ref()?)), is_end, zone)
            };
            (read(&list.start, false), read(&list.end, true))
        }
    };
    if start.zip(end).is_some_and(|(start, end)| end <= start) {
        return (0, None);
    }
    // A notice still listed after its end is still current.
    (start.unwrap_or(0), end.filter(|end| *end > now))
}

/// The token request a page makes for its list, on the page's own origin only.
fn list_request(
    html: &str,
    source: &str,
    request: &ListRequest,
) -> Result<(reqwest::Url, String), io::Error> {
    let error = || invalid("The page issued no notice list request");
    let pattern = format!(
        r"(?-u:\b)var {} ?= ?(\{{[^{{}}]*\}})",
        regex::escape(&request.variable)
    );
    let issued = Regex::new(&pattern).map_err(|_| error())?;
    let issued = issued.captures(html).ok_or_else(error)?;
    let settings: Value = serde_json::from_str(&issued[1]).map_err(|_| error())?;
    let url = web_link(&text(at(&settings, "ajaxUrl"))).ok_or_else(error)?;
    let nonce = text(at(&settings, "nonce"));
    let page = reqwest::Url::parse(source).map_err(|_| error())?;
    if url.origin() != page.origin() || !TOKEN.is_match(&nonce) {
        return Err(error());
    }
    Ok((url, format!("action={}&nonce={nonce}", request.action)))
}

/// Every item is a notice, whatever its wording.
pub fn decode(
    body: &str,
    source: &str,
    zone: Zone,
    list: &NoticeList,
    route_names: &RouteNames,
    now: i64,
) -> Result<Value, io::Error> {
    let script = list.script.as_ref().map(|id| {
        Regex::new(&format!(
            r#"(?is)<script(?-u:\b)[^>]* id="{}"[^>]*>(.*?)</script"#,
            regex::escape(id)
        ))
    });
    let json = match script {
        None => body,
        Some(script) => script
            .ok()
            .and_then(|script| script.captures(body))
            .and_then(|found| found.get(1))
            .ok_or_else(|| invalid("The page holds no notice list"))?
            .as_str(),
    };
    let root: Value = serde_json::from_str(json).map_err(|_| invalid("Malformed notice list"))?;
    let items = match &list.items {
        None => Some(&root),
        Some(path) => at(&root, path),
    };
    let items = items
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("Unrecognized notice list"))?;
    let mut ids = BTreeSet::new();
    let mut alerts = Vec::new();
    let mut has_skipped = false;
    for item in items {
        let wording = list
            .description
            .as_ref()
            .map_or_else(String::new, |path| strip_html(&text(at(item, path))));
        let mut title = line(at(item, &list.title));
        if title.is_empty() {
            title = wording.split('\n').next().unwrap_or_default().to_owned();
        }
        // One bad record must not hide the others.
        if title.is_empty() {
            has_skipped = true;
            continue;
        }
        if list
            .omit_prefixes
            .iter()
            .any(|prefix| wording.starts_with(prefix.as_str()))
        {
            continue;
        }
        let tags = list
            .routes
            .as_ref()
            .and_then(|routes| at(item, &routes.items)?.as_array())
            .map_or(&[][..], Vec::as_slice);
        let ours: Vec<(String, String)> =
            list.routes
                .iter()
                .flat_map(|routes| tags.iter().map(move |tag| (routes, tag)))
                .filter(|(routes, tag)| {
                    routes.operator.as_ref().is_none_or(|operator| {
                        operator.ids.contains(&text(at(tag, &operator.field)))
                    })
                })
                .map(|(routes, tag)| {
                    let label = match &routes.label {
                        Some(label) => line(at(tag, label)),
                        None => line(Some(tag)),
                    };
                    let direction = routes
                        .direction
                        .as_ref()
                        .map_or_else(String::new, |path| line(at(tag, path)));
                    (label, direction)
                })
                .collect();
        // Every route is another operator's.
        if !tags.is_empty() && ours.is_empty() {
            continue;
        }
        let link = list
            .link
            .as_ref()
            .and_then(|path| web_link(&text(at(item, path))));
        let is_theirs = link
            .as_ref()
            .and_then(reqwest::Url::host_str)
            .is_some_and(|name| {
                list.omit_link_hosts
                    .iter()
                    .any(|host| name == host || name.ends_with(&format!(".{host}")))
            });
        if tags.is_empty() && is_theirs {
            continue;
        }
        let routes = if ours.is_empty() {
            named_routes(&title, &wording, route_names)
        } else {
            routes_of_labels(ours.iter().map(|(label, _)| label.as_str()), route_names)
        };
        let base = match line(at(item, &list.id)) {
            id if id.is_empty() => format!("{source}#{title}"),
            id => format!("{source}#{id}"),
        };
        let mut id = base.clone();
        let mut copy = 2;
        while !ids.insert(id.clone()) {
            id = format!("{base}-{copy}");
            copy += 1;
        }
        let mut description: Vec<String> = wording
            .split('\n')
            .filter(|entry| !entry.is_empty() && *entry != title)
            .map(str::to_owned)
            .collect();
        let mut stated = BTreeSet::new();
        for (label, direction) in &ours {
            let entry = format!("Route {label}: {direction}");
            if !label.is_empty() && !direction.is_empty() && stated.insert(entry.clone()) {
                description.push(entry);
            }
        }
        let href = link.as_ref().map_or_else(
            || list.details_url.as_deref().unwrap_or(source),
            |link| link.as_str(),
        );
        description.push(format!(
            "[Details]({})",
            href.replace('(', "%28").replace(')', "%29")
        ));
        let label = list
            .effect
            .as_ref()
            .map_or_else(String::new, |path| line(at(item, path)))
            .to_uppercase()
            .replace(' ', "_");
        let effect = match list.default_effect {
            _ if EFFECTS.contains(&label.as_str()) => label.as_str(),
            Some(DefaultEffect::Detour) => "DETOUR",
            None => "UNKNOWN_EFFECT",
        };
        let (starts_at, ends_at) = period(item, list, now, zone);
        let mut alert = json!({
            "id": id,
            "title": title,
            "description": description.join("\n"),
            "effect": effect,
            // Rules keep a notice whose routes are unknown from reading as a suspension everywhere.
            "category": if routes.is_empty() { format!("{CATEGORY}-unrouted") } else { CATEGORY.to_owned() },
            "routes": routes,
            "stopScoped": false,
            "start_time": rfc3339(starts_at),
        });
        if let Some(end) = ends_at {
            alert["expires_at"] = json!(rfc3339(end));
        }
        alerts.push(alert);
    }
    if alerts.is_empty() && has_skipped {
        return Err(invalid("No readable notice in the list"));
    }
    Ok(Value::Array(alerts))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
    list: &NoticeList,
    route_names: &RouteNames,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let mut body = String::from_utf8(client.download(url, PAGE_LIMIT).await?.to_vec())?;
    if let Some(request) = &list.request {
        let (endpoint, form) =
            list_request(&body, url, request).map_err(|_| crate::upstream::Failure::Decode)?;
        let response = client
            .post(endpoint)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(form)
            .send()
            .await
            .map_err(|_| crate::upstream::Failure::Transport)?
            .error_for_status()
            .map_err(|_| crate::upstream::Failure::Http)?;
        body = response
            .text()
            .await
            .map_err(|_| crate::upstream::Failure::Transport)?;
    }
    let now = chrono::Utc::now().timestamp_millis();
    let alerts = decode(&body, url, zone, list, route_names, now)
        .map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial: true,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    fn contract() -> Value {
        serde_json::from_str(include_str!(
            "../../../../tests/fixtures/notice-list/contract.json"
        ))
        .unwrap()
    }

    #[test]
    fn test_matches_the_shared_notice_list_contract() {
        let contract = contract();
        let shared = &contract["notice"];
        let route_names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let list: super::NoticeList =
                serde_json::from_value(entry["noticeList"].clone()).unwrap();
            assert!(list.is_valid(), "{}", entry["name"]);
            let body = entry["body"]
                .as_str()
                .map_or_else(|| entry["body"].to_string(), str::to_owned);
            let result = super::decode(
                &body,
                contract["source"].as_str().unwrap(),
                contract["timeZone"].as_str().unwrap().parse().unwrap(),
                &list,
                &route_names,
                contract["now"].as_i64().unwrap(),
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    let field = |key: &str| notice.get(key).unwrap_or(&shared[key]);
                    let mut alert = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "effect": field("effect"),
                        "category": field("category"),
                        "routes": field("routeIds"),
                        "stopScoped": shared["stopScoped"],
                        "start_time": super::rfc3339(field("startsAt").as_i64().unwrap()),
                    });
                    if let Some(end) = notice.get("endsAt") {
                        alert["expires_at"] = json!(super::rfc3339(end.as_i64().unwrap()));
                    }
                    alert
                })
                .collect();
            assert_eq!(result.unwrap(), json!(expected), "{}", entry["name"]);
        }
    }

    #[test]
    fn requests_the_list_only_with_the_token_the_page_issued() {
        let contract = contract();
        for entry in contract["requests"].as_array().unwrap() {
            let request = serde_json::from_value(contract["request"].clone()).unwrap();
            let issued = super::list_request(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                &request,
            );
            match entry.get("url") {
                None => assert!(issued.is_err(), "{entry}"),
                Some(url) => {
                    let (endpoint, body) = issued.unwrap();
                    assert_eq!(
                        json!([endpoint.as_str(), body]),
                        json!([url, entry["body"]])
                    );
                }
            }
        }
    }
}
