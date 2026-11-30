//! Twin of `openCitiesNoticesParser.ts` for OpenCities news and advisory pages.
use super::news_flash_notices::{ascii_regex, is_complete, rfc3339};
use super::strip_html::{collapse_line, is_js_space, strip_html};
use crate::agencies::ScrapeOutcome;
use crate::util::zone::Zone;
use bytes::Bytes;
use chrono::{NaiveDate, TimeZone};
use reqwest::Url;
use scraper::{ElementRef, Html, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const INERT: &str = "script, style, template, noscript";
const MEDIA: &str = "img, iframe, video, object, embed";
/// Page furniture that never carries an advisory.
const FURNITURE: &str = ".oc-page-title, .list-item-container, .listing-results, .search-filter, .seamless-pagination, .seamless-pagination-info, .se-form-container";

fn selector(pattern: &str) -> Selector {
    Selector::parse(pattern).unwrap()
}

fn is_inert(element: &ElementRef<'_>) -> bool {
    let inert = selector(INERT);
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| inert.matches(&ancestor))
}

fn within<'a>(root: ElementRef<'a>, pattern: &str) -> Vec<ElementRef<'a>> {
    root.select(&selector(pattern))
        .filter(|element| !is_inert(element))
        .collect()
}

fn plain_html(html: &str) -> String {
    collapse_line(&strip_html(html))
}

fn plain(element: ElementRef<'_>) -> String {
    plain_html(&element.html())
}

/// The element's markup without inert content and the dropped descendants.
fn pruned(root: ElementRef<'_>, drop: impl Fn(&ElementRef<'_>) -> bool) -> String {
    let inert = selector(INERT);
    let mut html = root.html();
    for element in root.descendants().skip(1).filter_map(ElementRef::wrap) {
        if inert.matches(&element) || drop(&element) {
            html = html.replace(&element.html(), "");
        }
    }
    html
}

fn is_subscribe_button(element: &ElementRef<'_>) -> bool {
    selector("a.styled-button-calltoaction").matches(element)
        && element
            .value()
            .attr("href")
            .is_some_and(|href| href.starts_with("https://public.govdelivery.com/"))
        && ascii_regex(r"^subscribe\b").is_match(&plain(*element))
}

/// Local midnight of the posting date, or `None` when unreadable.
fn published_at(text: &str, zone: Zone) -> Option<i64> {
    let found = ascii_regex(
        r"^Published on (january|february|march|april|may|june|july|august|september|october|november|december) ([0-9]{1,2}), (20[0-9]{2})$",
    )
    .captures(text)?;
    let name = found[1][..3].to_lowercase();
    let month = MONTHS.iter().position(|month| *month == name)? as u32 + 1;
    NaiveDate::from_ymd_opt(found[3].parse().ok()?, month, found[2].parse().ok()?)
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .and_then(|local| zone.from_local_datetime(&local).earliest())
        .map(|date| date.timestamp_millis())
}

/// Wording is never read for scope or impact; manifest rules rate the category.
fn notice(id: &str, title: &str, body: &str, start: i64) -> Value {
    let separator = if body.is_empty() { "" } else { "\n" };
    json!({
        "id": id,
        "title": title,
        "description": format!("{body}{separator}[Notice]({id})"),
        "effect": "UNKNOWN_EFFECT",
        "category": "opencities-notices",
        "routes": [],
        "stopScoped": false,
        "start_time": rfc3339(start),
    })
}

/// Returns the notices and whether anything could only be partly read.
pub fn decode(html: &str, source: &str, zone: Zone) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let document = Html::parse_document(html);
    let contents = within(document.root_element(), "[id=\"main-content\"]");
    let &[content] = contents.as_slice() else {
        return Err(io::Error::other(
            "No content block; recovery is unconfirmed",
        ));
    };
    let page_title = within(content, ".oc-page-title")
        .first()
        .copied()
        .map(plain)
        .unwrap_or_default();
    if page_title.is_empty() {
        return Err(io::Error::other("No page title; recovery is unconfirmed"));
    }
    let items = within(content, ".list-item-container");
    if items.is_empty() && !within(content, ".news-list-container").is_empty() {
        return Err(io::Error::other(
            "Empty news listing; recovery is unconfirmed",
        ));
    }
    let base = Url::parse(source).map_err(io::Error::other)?;
    let item_furniture =
        selector(".list-item-title, .published-on, .tagged-as-list, .oc-thumbnail-image");
    // Later pages need a form postback, so a listing with more of them is a partial read.
    let pages = within(content, ".seamless-pagination-info");
    let first_of_one = ascii_regex(r"^Page 1 of 1$");
    let mut partial = if pages.is_empty() {
        !within(content, ".seamless-pagination").is_empty()
    } else {
        pages
            .iter()
            .any(|page| !first_of_one.is_match(&plain(*page)))
    };
    let mut alerts: Vec<Value> = Vec::new();
    for item in items {
        let title = within(item, ".list-item-title")
            .first()
            .copied()
            .map(plain)
            .unwrap_or_default();
        let href = within(item, "a[href]")
            .into_iter()
            .filter_map(|element| element.value().attr("href"))
            .map(|href| href.trim_matches(is_js_space))
            .find(|href| !href.is_empty());
        let Some(href) = href.filter(|_| !title.is_empty()) else {
            return Err(io::Error::other("Incomplete news item"));
        };
        let link = base.join(href).map_err(io::Error::other)?;
        if !matches!(link.scheme(), "https" | "http") {
            return Err(io::Error::other("Unsupported news item link"));
        }
        let published = within(item, ".published-on")
            .first()
            .copied()
            .and_then(|date| published_at(&plain(date), zone));
        let body = plain_html(&pruned(item, |element| item_furniture.matches(element)));
        partial |= published.is_none();
        alerts.push(notice(link.as_str(), &title, &body, published.unwrap_or(0)));
    }

    let furniture = selector(FURNITURE);
    let rest_html = pruned(content, |element| {
        furniture.matches(element) || is_subscribe_button(element)
    });
    let rest = plain_html(&rest_html);
    let media = !within(Html::parse_fragment(&rest_html).root_element(), MEDIA).is_empty();
    if !rest.is_empty() || media {
        // An image-only advisory cannot be read, only pointed to.
        partial |= media;
        alerts.push(notice(source, &page_title, &rest, 0));
    }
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
    fn test_matches_the_shared_opencities_notices_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/opencities-notices/contract.json"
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
                    json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "effect": notice["effect"],
                        "category": notice["category"],
                        "routes": notice["routeIds"],
                        "stopScoped": notice["stopScoped"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    })
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
