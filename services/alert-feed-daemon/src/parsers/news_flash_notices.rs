//! Twin of `newsFlashNoticesParser.ts` for CivicPlus News Flash widgets.
use super::strip_html::{collapse_line, is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use regex::Regex;
use reqwest::Url;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{collections::BTreeSet, error::Error, io};

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

/// Template content never renders, so nothing inside one counts.
fn is_inert(element: &ElementRef<'_>) -> bool {
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| ancestor.value().name() == "template")
}

fn within<'a>(root: ElementRef<'a>, selector: &Selector) -> Vec<ElementRef<'a>> {
    root.select(selector)
        .filter(|element| !is_inert(element))
        .collect()
}

/// A pattern with ASCII case folding and boundaries; `~` stands for JavaScript's `\s`.
pub(super) fn ascii_regex(pattern: &str) -> Regex {
    const SPACE: &str = r"(?u:[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}])";
    Regex::new(&format!("(?i-u){}", pattern.replace('~', SPACE))).unwrap()
}

/// Only whitespace and comments may follow the closing tag.
pub(super) fn is_complete(html: &str) -> bool {
    ascii_regex(r"</html~*>").find_iter(html).any(|tag| {
        let mut rest = &html[tag.end()..];
        loop {
            rest = rest.trim_start_matches(is_js_space);
            if rest.is_empty() {
                return true;
            }
            match rest
                .strip_prefix("<!--")
                .and_then(|comment| comment.split_once("-->"))
            {
                Some((_, after)) => rest = after,
                None => return false,
            }
        }
    })
}

/// `Some(Err(()))` is an impossible date; `None` leaves the notice open.
pub(super) fn stated_end(text: &str, zone: Zone) -> Option<Result<i64, ()>> {
    if ascii_regex(r"\b(?:extended|originally|ongoing|indefinitely)\b").is_match(text) {
        return None;
    }
    let end_word = ascii_regex(r"\b(?:through|thru|until)\b");
    let end_date = ascii_regex(
        r"^(?:through|thru)~+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?~+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?~+([0-9]{1,2})(?:st|nd|rd|th)?,?~+([2-9][0-9]{3})\b",
    );
    let weekday_range = ascii_regex(r"\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?~+$");
    let mut days: BTreeSet<(i32, u32, u32)> = BTreeSet::new();
    for word in end_word.find_iter(text) {
        let found = end_date.captures(&text[word.start()..])?;
        if weekday_range.is_match(&text[..word.start()]) {
            return None;
        }
        let name = found[1][..3].to_lowercase();
        let month = MONTHS.iter().position(|month| *month == name)? as u32 + 1;
        days.insert((found[3].parse().ok()?, month, found[2].parse().ok()?));
    }
    if days.len() != 1 {
        return None;
    }
    let (year, month, day) = days.pop_first()?;
    // The stated day is included, so the notice ends at the following local midnight.
    let end = NaiveDate::from_ymd_opt(year, month, day)
        .and_then(|date| date.succ_opt())
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .and_then(|local| zone.from_local_datetime(&local).earliest())
        .map(|date| date.timestamp_millis());
    Some(end.ok_or(()))
}

pub(super) fn rfc3339(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

struct Notice {
    link: String,
    title: String,
    description: String,
    ends_at: Option<i64>,
}

/// Returns the notices and whether any had an impossible end date.
pub fn decode(html: &str, source: &str, zone: Zone) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated news page"));
    }
    let document = Html::parse_document(html);
    let selector = |name: &str| Selector::parse(name).unwrap();
    let widgets = within(document.root_element(), &selector(".widgetNewsFlash"));
    if widgets.is_empty() {
        return Err(io::Error::other("No news widget; recovery is unconfirmed"));
    }
    let base = Url::parse(source).map_err(io::Error::other)?;
    let (item_selector, title_selector, summary_selector) = (
        selector(".widgetItem"),
        selector(".widgetTitle"),
        selector(".widgetDesc"),
    );
    let (read_on, anchor) = (selector(".readOn"), selector("a[href]"));
    let mut partial = false;
    let mut notices: Vec<Notice> = Vec::new();
    for widget in widgets {
        let items = within(widget, &item_selector);
        if items.is_empty() {
            return Err(io::Error::other(
                "Empty news widget; recovery is unconfirmed",
            ));
        }
        for item in items {
            let headings = within(item, &title_selector);
            let summaries = within(item, &summary_selector);
            let (&[heading], &[summary]) = (headings.as_slice(), summaries.as_slice()) else {
                return Err(io::Error::other("Unrecognized news item"));
            };
            let title = plain(heading);
            let full = plain(summary);
            let more = within(summary, &read_on)
                .first()
                .copied()
                .map(plain)
                .unwrap_or_default();
            let body = match full.strip_suffix(more.as_str()) {
                Some(body) if !more.is_empty() => body.trim_matches(is_js_space).to_owned(),
                _ => full.clone(),
            };
            let href = std::iter::once(heading)
                .filter(|element| element.value().name() == "a")
                .chain(within(heading, &anchor))
                .filter_map(|element| element.value().attr("href"))
                .map(|href| href.trim_matches(is_js_space))
                .find(|href| !href.is_empty());
            let Some(href) = href.filter(|_| !title.is_empty() && !body.is_empty()) else {
                return Err(io::Error::other("Incomplete news item"));
            };
            let link = base.join(href).map_err(io::Error::other)?;
            if !matches!(link.scheme(), "https" | "http") {
                return Err(io::Error::other("Unsupported news item link"));
            }
            let description = format!("{body}\n[Notice]({link})");
            let end = stated_end(&format!("{title}\n{body}"), zone);
            partial |= matches!(end, Some(Err(())));
            if let Some(existing) = notices.iter().find(|notice| notice.link == link.as_str()) {
                if existing.title != title || existing.description != description {
                    return Err(io::Error::other("Conflicting news items share a link"));
                }
                continue;
            }
            notices.push(Notice {
                link: link.into(),
                title,
                description,
                ends_at: end.and_then(Result::ok),
            });
        }
    }
    let alerts: Vec<Value> = notices
        .into_iter()
        .map(|notice| {
            let mut alert = json!({
                "id": notice.link,
                "title": notice.title,
                "description": notice.description,
                "routes": [],
                "start_time": rfc3339(0),
            });
            if let Some(ends_at) = notice.ends_at {
                alert["expires_at"] = json!(rfc3339(ends_at));
            }
            alert
        })
        .collect();
    Ok((json!(alerts), partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    zone: Zone,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (alerts, partial) =
        decode(&html, url, zone).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_news_flash_notices_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/news-flash-notices/contract.json"
        ))
        .unwrap();
        let zone: crate::util::zone::Zone = contract["timeZone"].as_str().unwrap().parse().unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                zone,
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let (alerts, partial) = result.unwrap();
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    let mut alert = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "routes": notice["routeIds"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    });
                    if let Some(end) = notice["endsAt"].as_i64() {
                        alert["expires_at"] = json!(super::rfc3339(end));
                    }
                    alert
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
