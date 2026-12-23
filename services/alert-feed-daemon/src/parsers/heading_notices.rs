//! Twin of headingServiceNoticesParser.ts. Published sections have no inferred dates or scope.
use super::strip_html::strip_html;
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use chrono::Datelike;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io, sync::LazyLock};

static CLEAR_STATEMENT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?i)^there are no (.+?) service changes planned at this time(?:[.!](?:\s|$)|$)",
    )
    .unwrap()
});

/// Only a declared whole-service name clears, so scoped claims never read as all-clear.
fn explicitly_clear(text: &str, clear_statement_names: &[String]) -> bool {
    CLEAR_STATEMENT
        .captures(text)
        .and_then(|captures| captures.get(1))
        .is_some_and(|qualifier| {
            let qualifier = qualifier.as_str().to_lowercase();
            clear_statement_names
                .iter()
                .any(|name| name.to_lowercase() == qualifier)
        })
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicationReference {
    pub publication_year: i32,
    pub valid_from: String,
    pub valid_through: String,
}

/// Source-declared facts the page itself cannot establish.
#[derive(Clone, Copy, Default)]
pub struct SourceDeclarations<'a> {
    pub publication_reference: Option<&'a PublicationReference>,
    pub clear_statement_names: &'a [String],
    pub notice_sections: &'a [String],
    pub notice_section_wrappers: bool,
}

/// An obfuscated address only resolves in the publisher's page scripts.
static PROTECTED_ADDRESS: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?is)<a\b[^>]*href="[^"]*/cdn-cgi/l/email-protection[^"]*"[^>]*>.*?</a>"#)
        .unwrap()
});

fn heading_rank(tag: &str) -> Option<u8> {
    match tag.as_bytes() {
        [b'h', rank @ b'1'..=b'6'] => Some(rank - b'0'),
        _ => None,
    }
}

fn is_page_chrome(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "nav" | "footer" | "aside")
}

/// False once a heading closes the section.
fn collect_section_lines(
    node: ElementRef<'_>,
    level: u8,
    source: &str,
    lines: &mut Vec<String>,
) -> bool {
    let tag = node.value().name();
    if is_page_chrome(tag) {
        return true;
    }
    let rank = heading_rank(tag);
    if rank.is_some_and(|rank| rank <= level) {
        return false;
    }
    if rank.is_some() || matches!(tag, "p" | "li" | "tr") {
        let text = notice_text(node, source)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if !text.is_empty() {
            lines.push(text);
        }
        return true;
    }
    node.children()
        .filter_map(ElementRef::wrap)
        .all(|child| collect_section_lines(child, level, source, lines))
}

fn holds_only(parent: ElementRef<'_>, child: ElementRef<'_>) -> bool {
    parent.children().all(|node| {
        node.id() == child.id()
            || match node.value() {
                Node::Comment(_) => true,
                // JavaScript's `trim`, which the TypeScript twin uses.
                Node::Text(text) => text
                    .chars()
                    .all(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'),
                _ => false,
            }
    })
}

/// Rich-text editors leave zero-width characters in headings, which no operator can see.
fn visible(text: &str) -> String {
    text.replace(
        |c: char| {
            matches!(
                c,
                '\u{AD}' | '\u{200B}'..='\u{200F}' | '\u{2060}' | '\u{FEFF}'
            )
        },
        "",
    )
    .split_whitespace()
    .collect::<Vec<_>>()
    .join(" ")
}

/// Declared sections of a page that is otherwise navigation and standing policy.
/// A section ends at the next heading of its level or at the end of its container.
/// With `wrappers`, a heading alone in its wrapper is read from after that wrapper instead.
/// A page without any of them fails, because a moved board looks the same as an empty one.
fn decode_notice_sections(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    notice_sections: &[String],
    wrappers: bool,
) -> Result<Value, io::Error> {
    let document = Html::parse_document(
        &PROTECTED_ADDRESS.replace_all(html, r##"<a href="#">email address</a>"##),
    );
    // A page with no main element is read whole, so only its closing tag proves it arrived.
    let (root_tag, closing) = if MAIN_START.is_match(html) {
        ("main", &MAIN_END)
    } else {
        ("body", &PAGE_END)
    };
    let main = document
        .select(&Selector::parse(root_tag).unwrap())
        .find(|main| {
            !main
                .ancestors()
                .filter_map(ElementRef::wrap)
                .any(|node| is_page_chrome(node.value().name()))
        })
        .filter(|_| closing.is_match(html))
        .ok_or_else(|| io::Error::other("Missing main service content"))?;
    let names: Vec<String> = notice_sections
        .iter()
        .map(|name| visible(name).to_lowercase())
        .collect();
    let mut sections: Vec<(String, Vec<String>)> = Vec::new();
    for heading in main.select(&Selector::parse("h1, h2, h3, h4, h5, h6").unwrap()) {
        if heading
            .ancestors()
            .filter_map(ElementRef::wrap)
            .take_while(|node| node.id() != main.id())
            .any(|node| {
                is_page_chrome(node.value().name()) || heading_rank(node.value().name()).is_some()
            })
        {
            continue;
        }
        let title = visible(&strip_html(&heading.html()));
        let lower = title.to_lowercase();
        if !names.iter().any(|name| {
            lower.strip_prefix(name.as_str()).is_some_and(|rest| {
                let rest = rest.trim_start();
                rest.is_empty() || rest.starts_with(['-', '–', '—', ':'])
            })
        }) {
            continue;
        }
        let level = heading_rank(heading.value().name()).unwrap_or(6);
        let mut lines = Vec::new();
        let mut opening = heading;
        if wrappers {
            while let Some(parent) = opening.parent().and_then(ElementRef::wrap)
                && parent.id() != main.id()
                && holds_only(parent, opening)
            {
                opening = parent;
            }
        }
        opening
            .next_siblings()
            .filter_map(ElementRef::wrap)
            .all(|node| collect_section_lines(node, level, source, &mut lines));
        if lines.is_empty() {
            return Err(io::Error::other("Notice section has no body"));
        }
        let index = sections
            .iter()
            .position(|(existing, _)| *existing == title)
            .unwrap_or_else(|| {
                sections.push((title, Vec::new()));
                sections.len() - 1
            });
        for line in lines {
            if !sections[index].1.contains(&line) {
                sections[index].1.push(line);
            }
        }
    }
    if sections.is_empty() {
        return Err(io::Error::other(
            "No declared notice section; recovery is unconfirmed",
        ));
    }
    Ok(Value::Array(
        sections
            .into_iter()
            .map(|(title, lines)| {
                let description = lines.join("\n");
                let text = format!("{title}\n{description}");
                // Operators list the routes a change leaves alone, which are not its scope.
                let scoped = with_route_lists(
                    &sentence_parts(&text)
                        .into_iter()
                        .flat_map(|sentence| sentence.split(';'))
                        .filter(|clause| {
                            !has_whole_token(clause, "unaffected")
                                && !has_whole_token(clause, "not affected")
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
                let routes: Vec<_> = route_names
                    .iter()
                    .filter(|(_, names)| names.iter().any(|name| has_whole_token(&scoped, name)))
                    .map(|(id, _)| id.clone())
                    .collect();
                json!({"id": format!("{source}#{title}"), "title": title, "description": description, "routes": routes, "start_time": "1970-01-01T00:00:00Z"})
            })
            .collect(),
    ))
}

/// Route headings establish scope independently of alternatives in their body.
fn route_heading_articles(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
) -> Result<Option<Value>, io::Error> {
    let document = Html::parse_document(html);
    let articles = Selector::parse("article").unwrap();
    let headings = Selector::parse("h1,h2,h3,h4,h5,h6").unwrap();
    let pattern = regex::Regex::new(r"(?i)^(?:Ligne|Route)\s*#\s*[\p{L}\d+-]+$").unwrap();
    fn body(node: ElementRef<'_>, source: &str) -> String {
        let tag = node.value().name();
        if matches!(tag, "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
            return String::new();
        }
        if matches!(tag, "script" | "style" | "br") {
            return " ".into();
        }
        if tag == "a" {
            return notice_text(node, source);
        }
        let mut text = String::new();
        for child in node.children() {
            if let Some(element) = ElementRef::wrap(child) {
                text.push_str(&body(element, source));
            } else if let Node::Text(value) = child.value() {
                text.push_str(value);
            }
        }
        if matches!(tag, "article" | "div" | "p" | "li" | "section") {
            text.push(' ');
        }
        text
    }
    let mut alerts = Vec::new();
    let mut unrecognized_article = false;
    for article in document.select(&articles) {
        if article
            .ancestors()
            .filter_map(ElementRef::wrap)
            .any(|node| matches!(node.value().name(), "nav" | "footer" | "aside"))
        {
            continue;
        }
        if article.select(&articles).next().is_some() {
            continue;
        }
        let titles: Vec<_> = article.select(&headings).collect();
        if titles.len() != 1 {
            unrecognized_article = true;
            continue;
        }
        let title = strip_html(&titles[0].html()).trim().to_string();
        if !pattern.is_match(&title) {
            unrecognized_article = true;
            continue;
        }
        let routes: Vec<_> = route_names
            .iter()
            .filter(|(_, names)| {
                names
                    .iter()
                    .any(|name| name.to_lowercase() == title.to_lowercase())
            })
            .map(|(id, _)| id.clone())
            .collect();
        if routes.is_empty() {
            return Err(io::Error::other("Unmapped route article heading"));
        }
        let description = body(article, source)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if description.is_empty() {
            return Err(io::Error::other("Route article has no body"));
        }
        alerts.push(json!({"id": format!("{source}#{title}"), "title":title, "description":description, "routes":routes, "start_time":"1970-01-01T00:00:00Z"}));
    }
    if !alerts.is_empty() && unrecognized_article {
        return Err(io::Error::other("Incomplete route article board"));
    }
    Ok(if alerts.is_empty() {
        None
    } else {
        Some(json!(alerts))
    })
}

/// Byte length of the label on a heading that calls itself a service announcement.
fn announcement_label(title: &str) -> Option<usize> {
    let lower = title.to_ascii_lowercase();
    let rest = lower.strip_prefix("service ")?;
    let rest = ["announcements", "announcement", "advisory"]
        .iter()
        .find_map(|label| rest.strip_prefix(label))?;
    let rest = rest.strip_prefix(" update").unwrap_or(rest);
    let subject = rest
        .trim_start()
        .strip_prefix(['-', '–', '—', ':'])?
        .trim_start();
    Some(title.len() - subject.len())
}

static MAIN_START: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)<main[\s>]").unwrap());
static PAGE_END: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)</html\s*>(?:\s|<!--(?s:.)*?-->)*$").unwrap());
/// A closing tag proves a response was not cut off inside the content.
static MAIN_END: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)</main[\s/>]").unwrap());
static ROUTE_LIST_START: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)\broutes\s+(\d{1,3}[a-z]?)\b").unwrap());
static ROUTE_LIST_NEXT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^(?:\s*,\s*(?:(?:and\b|&)\s*)?|\s+and\s+|\s*&\s*)(\d{1,3}[a-z]?)\b")
        .unwrap()
});
/// A number that counts time rather than naming a route ends the list.
static ROUTE_LIST_UNIT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?i)^(?::|\.\d|%|[\s-]*(?:(?:minutes?|mins?|hours?|days?|weeks?)\b|[ap]\.?m\b))",
    )
    .unwrap()
});

/// Spells out each member of "Routes 1, 2 and 3" so declared route names can match it.
fn with_route_lists(text: &str) -> String {
    let mut expanded = text.to_string();
    for start in ROUTE_LIST_START.captures_iter(text) {
        let mut rest = &text[start.get(0).map_or(0, |matched| matched.end())..];
        if !ROUTE_LIST_NEXT.is_match(rest) {
            continue;
        }
        expanded.push_str(&format!("; Route {}", &start[1]));
        while let Some(next) = ROUTE_LIST_NEXT.captures(rest) {
            rest = &rest[next[0].len()..];
            if ROUTE_LIST_UNIT.is_match(rest) {
                break;
            }
            expanded.push_str(&format!("; Routes {0}; Route {0}", &next[1]));
        }
    }
    expanded
}

fn opening_sentence(text: &str) -> &str {
    text.char_indices()
        .zip(text.chars().skip(1))
        .find(|((_, end), next)| matches!(end, '.' | '!' | '?') && next.is_whitespace())
        .map_or(text, |((at, _), _)| &text[..=at])
}

fn has_notice_text(text: &str) -> bool {
    let text = text.to_lowercase();
    let words: Vec<_> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let normalized = format!(" {} ", words.join(" "));
    [
        "detour",
        "closure",
        "outage",
        "outages",
        "temporarily closed",
        "service alert",
        "service alerts",
        "not be running",
        "service disruption",
        "affected services",
        "service change",
        "service changes",
        "schedule change",
        "schedule changes",
        "schedule adjustment",
        "schedule adjustments",
        "route adjustment",
        "route adjustments",
        "route status",
        "not in service",
        "not operating",
        "combined with",
        "combined into",
    ]
    .iter()
    .any(|phrase| normalized.contains(&format!(" {phrase} ")))
}

pub(super) fn notice_text(element: ElementRef<'_>, source: &str) -> String {
    match element.value().name() {
        "script" | "style" | "br" => return " ".into(),
        "a" => {
            let label = strip_html(&element.html()).replace(['[', ']'], "");
            if let Some(url) = element
                .value()
                .attr("href")
                .filter(|href| !href.is_empty())
                .and_then(|href| reqwest::Url::parse(source).ok()?.join(href).ok())
                .filter(|url| matches!(url.scheme(), "http" | "https"))
            {
                return format!(
                    "[{label}]({})",
                    url.as_str().replace('(', "%28").replace(')', "%29")
                );
            }
            return label;
        }
        _ => {}
    }
    let mut text = String::new();
    for child in element.children() {
        if let Some(child_element) = ElementRef::wrap(child) {
            text.push_str(&notice_text(child_element, source));
        } else if let Node::Text(value) = child.value() {
            text.push_str(value);
        }
    }
    if matches!(element.value().name(), "th" | "td" | "li" | "p") {
        text.push(' ');
    }
    text
}

pub(super) fn has_whole_token(text: &str, token: &str) -> bool {
    let text = text.to_lowercase();
    let token = token.to_lowercase();
    text.match_indices(&token).any(|(at, _)| {
        !text[..at]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric())
            && !text[at + token.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

pub fn decode(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
) -> Result<Value, io::Error> {
    decode_with_reference(
        html,
        source,
        route_names,
        stop_names,
        time_zone,
        SourceDeclarations::default(),
    )
}

pub fn decode_with_reference(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    declarations: SourceDeclarations<'_>,
) -> Result<Value, io::Error> {
    decode_at(
        html,
        source,
        route_names,
        stop_names,
        time_zone,
        chrono::Utc::now().timestamp_millis(),
        declarations,
    )
}

fn featured_urls(html: &str, source: &str) -> Result<Option<Vec<String>>, io::Error> {
    let document = Html::parse_document(html);
    let selector = Selector::parse(".featured-update-card").unwrap();
    let cards: Vec<_> = document.select(&selector).collect();
    if cards.is_empty() {
        return Ok(None);
    }
    let mut urls = Vec::new();
    for card in cards {
        let get = |selector: &str| card.select(&Selector::parse(selector).unwrap()).next();
        let title =
            get(".field--name-title").ok_or_else(|| io::Error::other("Missing featured title"))?;
        let caption =
            get(".text-caption").ok_or_else(|| io::Error::other("Missing featured caption"))?;
        let link = get("a[href]").ok_or_else(|| io::Error::other("Missing featured link"))?;
        if strip_html(&title.html()).trim().is_empty() {
            return Err(io::Error::other("Missing featured title"));
        }
        let status = card
            .select(&Selector::parse("span,div").unwrap())
            .map(|n| strip_html(&n.html()).trim().to_string())
            .collect::<Vec<_>>();
        if status.iter().any(|s| s == "Complete") && strip_html(&caption.html()).contains("Ended:")
        {
            continue;
        }
        if !status
            .iter()
            .any(|s| ["active", "in progress", "upcoming"].contains(&s.to_lowercase().as_str()))
        {
            return Err(io::Error::other("Unknown featured status"));
        }
        let base = reqwest::Url::parse(source).map_err(io::Error::other)?;
        let url = base
            .join(link.value().attr("href").unwrap())
            .map_err(io::Error::other)?;
        if base.origin() != url.origin() {
            return Err(io::Error::other("Foreign featured update"));
        }
        let url = url.to_string();
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    Ok(Some(urls))
}
fn featured_body(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    now_ms: i64,
    declarations: SourceDeclarations<'_>,
) -> Result<Value, io::Error> {
    match decode_body_at(
        html,
        source,
        route_names,
        stop_names,
        time_zone,
        now_ms,
        declarations,
    ) {
        Ok(v) => Ok(v),
        Err(e) if e.to_string() == "No recognizable service notices; recovery is unconfirmed" => {
            Ok(json!([]))
        }
        Err(e) => Err(e),
    }
}

fn decode_at(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    now_ms: i64,
    declarations: SourceDeclarations<'_>,
) -> Result<Value, io::Error> {
    if !declarations.notice_sections.is_empty() {
        return decode_notice_sections(
            html,
            source,
            route_names,
            declarations.notice_sections,
            declarations.notice_section_wrappers,
        );
    }
    if let Some(urls) = featured_urls(html, source)? {
        if !urls.is_empty() {
            return Err(io::Error::other("Service updates require detail pages"));
        }
        return featured_body(
            html,
            source,
            route_names,
            stop_names,
            time_zone,
            now_ms,
            declarations,
        );
    }
    decode_body_at(
        html,
        source,
        route_names,
        stop_names,
        time_zone,
        now_ms,
        declarations,
    )
}
/// A configured stop key is an authored label, so interpretation must not hide it as a feed ID.
fn flag_published_stop_labels(
    notices: &mut Value,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
) {
    for notice in notices.as_array_mut().into_iter().flatten() {
        let targets = notice.get_mut("targets").and_then(Value::as_array_mut);
        for target in targets.into_iter().flatten() {
            if target["stopId"]
                .as_str()
                .is_some_and(|id| stop_names.contains_key(id))
            {
                target["publishedStopLabel"] = json!(true);
            }
        }
    }
}

fn decode_body_at(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    now_ms: i64,
    declarations: SourceDeclarations<'_>,
) -> Result<Value, io::Error> {
    let mut notices = decode_notice_board(
        html,
        source,
        route_names,
        stop_names,
        time_zone,
        now_ms,
        declarations,
    )?;
    flag_published_stop_labels(&mut notices, stop_names);
    Ok(notices)
}

fn decode_notice_board(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    now_ms: i64,
    declarations: SourceDeclarations<'_>,
) -> Result<Value, io::Error> {
    if let Some(page) = super::municipal_news::decode(html, source, now_ms, time_zone)? {
        return Ok(Value::Array(page.alerts));
    }
    if let Some(detail) = super::linked_service_notices::decode_detail(
        html,
        source,
        time_zone,
        route_names,
        stop_names,
    )? {
        return Ok(detail);
    }
    if let Some(board) = super::embedded_service_notices::decode(
        html,
        source,
        route_names,
        time_zone,
        now_ms,
        declarations.publication_reference,
    )? {
        return Ok(board);
    }
    if let Some(articles) = route_heading_articles(html, source, route_names)? {
        return Ok(articles);
    }
    let SourceDeclarations {
        publication_reference,
        clear_statement_names,
        ..
    } = declarations;
    if let Some(board) = transit_notice_board(html, source, route_names, time_zone)? {
        return Ok(board);
    }
    if let Some(status) = super::component_service_status::decode(
        html,
        &serde_json::to_value(route_names)?,
        &serde_json::to_value(stop_names)?,
    )? {
        return Ok(status);
    }
    let disclosure = match disclosure_accordion_notices(html)? {
        Some(value) => Some(value),
        None => accordion_group_notices(html)?,
    };
    let normalized = match disclosure {
        Some(value) if value.is_empty() => return Ok(json!([])),
        Some(value) => Some(value),
        None => match accordion_notices(html)? {
            Some(value) => Some(value),
            None => component_notices(html)?,
        },
    };
    let document = Html::parse_document(normalized.as_deref().unwrap_or(html));
    let main_selector = Selector::parse("main").unwrap();
    let block_selector = Selector::parse("h2, h3, h4, p, li, tr, hr").unwrap();
    let main = document
        .select(&main_selector)
        .next()
        .filter(|_| MAIN_END.is_match(normalized.as_deref().unwrap_or(html)))
        .ok_or_else(|| io::Error::other("Missing main service content"))?;
    if let Some(cards) = decode_update_cards(
        main,
        source,
        route_names,
        stop_names,
        time_zone,
        now_ms,
        publication_reference,
    )? {
        return Ok(cards);
    }
    if let Some(article) = decode_route_list_article(main, source, route_names, time_zone)? {
        return Ok(article);
    }
    if let Some(article) =
        decode_published_article(main, source, route_names, stop_names, time_zone)?
    {
        return Ok(article);
    }
    struct Section {
        title: String,
        posted_at: Option<i64>,
        listed: bool,
        body: Vec<(String, String, Vec<Value>)>,
    }
    let mut sections: Vec<Section> = Vec::new();
    let mut pending_date: Option<i64> = None;
    let mut separated = false;
    let mut confirmed_clear = false;
    for block in main.select(&block_selector) {
        if block
            .ancestors()
            .filter_map(scraper::ElementRef::wrap)
            .any(|parent| {
                matches!(
                    parent.value().name(),
                    "nav" | "footer" | "aside" | "script" | "style"
                )
            })
        {
            continue;
        }
        let tag = block.value().name();
        if tag == "hr" {
            separated = !sections.last().is_some_and(|section| {
                section
                    .body
                    .iter()
                    .any(|(plain, _, _)| plain.to_lowercase().starts_with("route(s):"))
            });
            pending_date = None;
            continue;
        }
        // A row owns its nested paragraphs, as in the TypeScript tree walk.
        if block
            .ancestors()
            .skip(1)
            .filter_map(ElementRef::wrap)
            .any(|p| matches!(p.value().name(), "tr" | "li" | "p"))
        {
            continue;
        }
        let row_html = block
            .html()
            .replace("</th>", " </th>")
            .replace("</td>", " </td>");
        let text = strip_html(&row_html)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let text = text.strip_prefix("* ").unwrap_or(&text).to_string();
        if tag == "p" && explicitly_clear(&text, clear_statement_names) {
            confirmed_clear = true;
        }
        if text.is_empty() {
            continue;
        }
        let date_parts: Vec<_> = text.split_whitespace().collect();
        let date_shape = date_parts.len() == 3
            && [
                "january",
                "february",
                "march",
                "april",
                "may",
                "june",
                "july",
                "august",
                "september",
                "october",
                "november",
                "december",
            ]
            .contains(&date_parts[0].to_lowercase().as_str())
            && date_parts[1].ends_with(',')
            && (2..=3).contains(&date_parts[1].len())
            && date_parts[1]
                .trim_end_matches(',')
                .chars()
                .all(|c| c.is_ascii_digit())
            && date_parts[2].len() == 4
            && date_parts[2].chars().all(|c| c.is_ascii_digit());
        if tag == "p" && date_shape {
            let date = chrono::NaiveDate::parse_from_str(&text, "%B %d, %Y")
                .map_err(|_| io::Error::other("Invalid notice publication date"))?;
            pending_date = Some(
                date.and_hms_opt(0, 0, 0)
                    .unwrap()
                    .and_utc()
                    .timestamp_millis(),
            );
            continue;
        }
        if matches!(tag, "p" | "li" | "tr") {
            if separated {
                continue;
            }
            if let Some(section) = sections.last_mut() {
                let formatted = notice_text(block, source)
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                let formatted = formatted
                    .strip_prefix("* ")
                    .unwrap_or(&formatted)
                    .to_string();
                section
                    .body
                    .push((text, formatted, closed_stop_targets(block, route_names)));
            }
        } else {
            sections.push(Section {
                title: text,
                posted_at: if tag == "h4" { pending_date } else { None },
                listed: block.value().attr(LISTED_NOTICE).is_some(),
                body: Vec::new(),
            });
            pending_date = None;
            separated = false;
        }
    }
    let mut notices: Vec<Value> = Vec::new();
    let mut targets_by_id: std::collections::BTreeMap<String, Vec<Value>> =
        std::collections::BTreeMap::new();
    for Section {
        title,
        posted_at,
        listed,
        body,
    } in sections
    {
        let label = announcement_label(&title);
        let notice_start =
            if label.is_some() || posted_at.is_some() || listed || has_notice_text(&title) {
                Some(0)
            } else {
                body.iter().position(|(plain, _, _)| has_notice_text(plain))
            };
        let Some(notice_start) = notice_start else {
            continue;
        };
        let targets: Vec<Value> = body
            .iter()
            .skip(notice_start)
            .flat_map(|(_, _, targets)| targets.clone())
            .collect();
        // The label names the board, so a card with a blank subject takes its opening sentence.
        let opening = body
            .get(notice_start)
            .map(|(plain, _, _)| opening_sentence(plain).to_string());
        let body: Vec<_> = body
            .into_iter()
            .skip(notice_start)
            .map(|(_, text, _)| text)
            .collect();
        if body.is_empty() {
            return Err(io::Error::other("Service notice has no body"));
        }
        let title = match label {
            Some(length) if title.len() > length => title[length..].to_string(),
            Some(_) => opening.unwrap_or_default(),
            None => title,
        };
        let mut paragraphs: Vec<String> = Vec::new();
        let identity = format!(
            "{source}#{}{title}",
            posted_at.map(|at| format!("{at}-")).unwrap_or_default()
        );
        let merged_targets = targets_by_id.entry(identity.clone()).or_default();
        merged_targets.extend(targets);
        let targets = merged_targets.clone();
        let existing = notices.iter().position(|notice| notice["id"] == identity);
        if let Some(index) = existing {
            let prior = &notices[index];
            paragraphs.extend(
                prior["description"]
                    .as_str()
                    .unwrap()
                    .split('\n')
                    .map(str::to_string),
            );
        }
        for paragraph in body {
            if !paragraphs.contains(&paragraph) {
                paragraphs.push(paragraph);
            }
        }
        let description = paragraphs.join("\n");
        let labelled = labelled_notice_period(&description, time_zone)?;
        let caption = description.lines().find(|line| {
            let line = line.to_lowercase();
            line.starts_with("route(s):")
                || line.starts_with("routes:")
                || line.starts_with("route:")
        });
        let text = with_route_lists(
            &caption.map_or_else(|| format!("{title}\n{description}"), str::to_string),
        );
        let routes: Vec<_> = route_names
            .iter()
            .filter(|(_, names)| names.iter().any(|name| has_whole_token(&text, name)))
            .map(|(id, _)| id.clone())
            .collect();
        let caption = description
            .lines()
            .find(|line| line.to_lowercase().starts_with("affected stations:"));
        let caption_stations: std::collections::BTreeMap<_, _> = stop_names
            .iter()
            .filter(|(_, names)| {
                names
                    .iter()
                    .any(|name| caption.is_some_and(|text| has_whole_token(text, name)))
            })
            .map(|(id, names)| (id.clone(), names.clone()))
            .collect();
        let affected_description = sentence_parts(&description)
            .into_iter()
            .filter(|paragraph| {
                !has_whole_token(paragraph, "shuttle")
                    || ["closed", "closure", "outage", "out of service"]
                        .iter()
                        .any(|word| has_whole_token(paragraph, word))
            })
            .collect::<Vec<_>>()
            .join(" ");
        let candidates = if caption.is_some() {
            &caption_stations
        } else {
            stop_names
        };
        let stations: Vec<_> = candidates
            .iter()
            .filter(|(_, names)| {
                names.iter().any(|name| {
                    caption.is_some_and(|text| has_whole_token(text, name))
                        || has_whole_token(&title, name)
                        || if name.split_whitespace().any(|word| {
                            word.eq_ignore_ascii_case("station")
                                || word.eq_ignore_ascii_case("terminal")
                        }) {
                            has_whole_token(&affected_description, name)
                        } else {
                            ["Station", "Terminal"].iter().any(|kind| {
                                has_whole_token(&affected_description, &format!("{name} {kind}"))
                            })
                        }
                })
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut notice = json!({"id": identity, "title": title, "description": description, "routes": routes, "start_time": "1970-01-01T00:00:00Z"});
        if let Some(posted_at) = posted_at {
            notice["start_time"] = json!(
                chrono::DateTime::from_timestamp_millis(posted_at)
                    .unwrap()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            );
        }
        if let Some((start, end)) = labelled {
            notice["start_time"] = json!(
                chrono::DateTime::from_timestamp_millis(start)
                    .unwrap()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            );
            if let Some(end) = end {
                notice["expires_at"] = json!(
                    chrono::DateTime::from_timestamp_millis(end)
                        .unwrap()
                        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                );
            }
        }
        if !stop_names.is_empty() || !targets.is_empty() {
            if targets.is_empty() {
                notice["stops"] = json!(stations);
                notice["targets"] = json!(
                    stations
                        .iter()
                        .map(|id| json!({"stopId":id}))
                        .collect::<Vec<_>>()
                );
            } else {
                let mut unique = Vec::new();
                for target in targets {
                    if !unique.contains(&target) {
                        unique.push(target);
                    }
                }
                notice["stops"] = json!([]);
                notice["targets"] = json!(unique);
            }
        }
        if let Some(index) = existing {
            notices[index] = notice;
        } else {
            notices.push(notice);
        }
    }
    let mut expanded = Vec::new();
    let clock_re = regex::Regex::new(r"(?im)^Time: (\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?) (?:to|-) (\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?)$").unwrap();
    for notice in notices {
        let description = notice["description"].as_str().unwrap_or("");

        let clocked = clock_re.is_match(description);
        if clocked
            && description
                .lines()
                .any(|line| line.to_lowercase().starts_with("route(s):"))
            && notice["expires_at"].is_string()
        {
            let start =
                chrono::DateTime::parse_from_rfc3339(notice["start_time"].as_str().unwrap())
                    .unwrap()
                    .with_timezone(time_zone);
            let end = chrono::DateTime::parse_from_rfc3339(notice["expires_at"].as_str().unwrap())
                .unwrap()
                .with_timezone(time_zone);
            let mut date = start.date_naive();
            let mut periods = Vec::new();
            while date <= end.date_naive() {
                if periods.len() >= 366 {
                    return Err(io::Error::other("Labelled daily notice exceeds one year"));
                }
                use chrono::TimeZone;
                let mut daily = notice.clone();
                let from = time_zone
                    .from_local_datetime(&date.and_time(start.time()))
                    .single()
                    .ok_or_else(|| io::Error::other("Ambiguous daily service clock"))?;
                let until = time_zone
                    .from_local_datetime(&date.and_time(end.time()))
                    .single()
                    .ok_or_else(|| io::Error::other("Ambiguous daily service clock"))?;
                daily["start_time"] = json!(
                    from.with_timezone(&chrono::Utc)
                        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                );
                daily["expires_at"] = json!(
                    until
                        .with_timezone(&chrono::Utc)
                        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                );
                daily["id"] = json!(format!(
                    "{}#{}",
                    notice["id"].as_str().unwrap(),
                    from.timestamp_millis()
                ));
                periods.push(daily);
                date = date.succ_opt().unwrap();
            }
            if periods.len() == 1 {
                periods[0]["id"] = notice["id"].clone();
            }
            expanded.extend(periods);
        } else {
            expanded.push(notice);
        }
    }
    let notices = expanded;
    if notices.is_empty() && !confirmed_clear {
        return Err(io::Error::other(
            "No recognizable service notices; recovery is unconfirmed",
        ));
    }
    Ok(Value::Array(notices))
}

// Extract just the stated date range so surrounding dates cannot change its boundaries.
fn transit_notice_board(
    html: &str,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
) -> Result<Option<Value>, io::Error> {
    let document = Html::parse_document(html);
    let selector = Selector::parse(".paragraph--type--transit-service-notice").unwrap();
    let rows: Vec<_> = document.select(&selector).collect();
    if rows.is_empty() {
        return Ok(None);
    }
    let clock_re = regex::Regex::new(r"(\d{1,2}):(\d{2})\s*$").unwrap();
    let year_re = regex::Regex::new(r"\b(\d{4})\b").unwrap();
    let timestamp = |text: &str| -> Result<i64, io::Error> {
        let clock = clock_re
            .captures(text)
            .ok_or_else(|| io::Error::other("Invalid transit notice service time"))?;
        let year: i32 = year_re
            .captures(text)
            .and_then(|c| c[1].parse().ok())
            .ok_or_else(|| io::Error::other("Invalid transit notice service year"))?;
        let date = crate::util::time::extract_dates(&text[..clock.get(0).unwrap().start()], year)
            .first()
            .copied()
            .ok_or_else(|| io::Error::other("Invalid transit notice service date"))?;
        let hour: u32 = clock[1].parse().unwrap();
        let minute: u32 = clock[2].parse().unwrap();
        if hour > 23 || minute > 59 {
            return Err(io::Error::other("Invalid transit notice service clock"));
        }
        use chrono::TimeZone;
        let date = time_zone
            .from_local_datetime(&date.and_hms_opt(hour, minute, 0).unwrap())
            .single()
            .ok_or_else(|| io::Error::other("Ambiguous service time"))?;
        Ok(date.timestamp_millis())
    };
    let effective_re = regex::Regex::new(r"(?im)(?:^|\n)Date Effective:\s*([^\n]+)").unwrap();
    let departure_re = regex::Regex::new(r"(?i)departing at (.*?) from ").unwrap();
    let arrival_re = regex::Regex::new(r"(?i)arriving at (.*?\d{1,2}:\d{2})\b").unwrap();
    let stop_re = regex::Regex::new(r"\((\d+)\)|@\s*(\d+)").unwrap();
    let mut notices = Vec::new();
    let raw_re = regex::Regex::new(r"(?i)^Routes?:\s*([A-Za-z0-9]+)").unwrap();
    let direction_re =
        regex::Regex::new(r"(?i)\b(Inbound|Outbound|Northbound|Southbound|Eastbound|Westbound)\b")
            .unwrap();
    for row in rows {
        let field = |name: &str| -> Result<String, io::Error> {
            let selector =
                Selector::parse(&format!(".field--name-field-tm-rss-{name} > .field__item"))
                    .unwrap();
            row.select(&selector)
                .next()
                .map(|e| strip_html(&e.html()))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| io::Error::other("Incomplete transit notice field"))
        };
        let title = field("title")?;
        let description = field("description")?;
        let time_selector = Selector::parse("time[datetime]").unwrap();
        let published = row
            .select(&time_selector)
            .next()
            .and_then(|n| n.value().attr("datetime"))
            .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
            .ok_or_else(|| io::Error::other("Incomplete transit notice content"))?;
        let cancelled = title.to_lowercase().contains("trip departing at")
            && description.to_lowercase().contains("is cancelled");
        let effective = effective_re
            .captures(&description)
            .map(|c| c[1].to_string())
            .filter(|s| !s.eq_ignore_ascii_case("Immediate"));
        let departure = if cancelled {
            departure_re
                .captures(&description)
                .map(|c| c[1].to_string())
        } else {
            None
        };
        let arrival = if cancelled {
            arrival_re.captures(&description).map(|c| c[1].to_string())
        } else {
            None
        };
        if cancelled && (departure.is_none() || arrival.is_none()) {
            return Err(io::Error::other(
                "Cancelled trip requires its service window",
            ));
        }
        let start = departure
            .as_ref()
            .or(effective.as_ref())
            .map(|s| timestamp(s))
            .transpose()?
            .unwrap_or(published.timestamp_millis());
        let end = arrival.as_ref().map(|s| timestamp(s)).transpose()?;
        if end.is_some_and(|end| end < start) {
            return Err(io::Error::other("Invalid cancelled trip service window"));
        }
        let trip_caption = title
            .split_whitespace()
            .take(3)
            .collect::<Vec<_>>()
            .join(" ");
        let caption = description
            .lines()
            .find(|s| s.starts_with("Routes:") || s.starts_with("Route:"))
            .unwrap_or(if cancelled { &trip_caption } else { &title });
        let mut routes: Vec<_> = route_names
            .iter()
            .filter(|(_, names)| names.iter().any(|name| has_whole_token(caption, name)))
            .map(|(id, _)| id.clone())
            .collect();
        if routes.is_empty()
            && let Some(raw) = raw_re.captures(caption)
        {
            routes.push(raw[1].to_string());
        }
        let direction = direction_re.captures(caption).map(|c| c[1].to_string());
        let stop_scoped = title.to_lowercase().contains("stop closure");
        let stop = if title.to_lowercase().contains("stop closure") {
            stop_re
                .captures(&title)
                .and_then(|c| c.get(1).or_else(|| c.get(2)))
                .map(|m| m.as_str().to_string())
        } else {
            None
        };
        let mut notice = json!({"id":format!("{source}#{title}"),"title":title,"description":description,"routes":routes,"start_time":chrono::DateTime::from_timestamp_millis(start).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs,true)});
        if let Some(end) = end {
            notice["expires_at"] = json!(
                chrono::DateTime::from_timestamp_millis(end)
                    .unwrap()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            );
        }
        if cancelled {
            notice["tripScoped"] = json!(true);
            notice["effect"] = json!("NO_SERVICE");
        } else if description.to_lowercase().starts_with("detour notice") {
            notice["effect"] = json!("DETOUR");
        }
        if let Some(stop) = stop {
            notice["stops"] = json!([stop]);
            notice["targets"] = if routes.is_empty() {
                json!([{"stopId":stop}])
            } else {
                json!(
                    routes
                        .iter()
                        .map(|route| json!({"routeId":route,"stopId":stop}))
                        .collect::<Vec<_>>()
                )
            };
        }
        if stop_scoped {
            notice["stopScoped"] = json!(true);
        }
        if let Some(direction) = direction {
            if !notice["targets"].is_array() {
                notice["targets"] = json!(
                    routes
                        .iter()
                        .map(|id| json!({"routeId":id}))
                        .collect::<Vec<_>>()
                );
            }
            for target in notice["targets"].as_array_mut().unwrap() {
                target["directionText"] = json!(direction);
            }
        }
        notices.push(notice);
    }
    Ok(Some(json!(notices)))
}

fn labelled_notice_period(
    description: &str,
    time_zone: &crate::util::zone::Zone,
) -> Result<Option<(i64, Option<i64>)>, io::Error> {
    use crate::util::time::{extract_dates, extract_times, make_zoned_timestamp};
    if !description
        .lines()
        .any(|line| line.to_lowercase().starts_with("route(s):"))
    {
        return Ok(None);
    }
    let normalized = description.replace("Sept.", "Sep").replace("Sept", "Sep");
    let fields = regex::Regex::new(
        r"(?im)(?:^|\n| )((?:Start |End )?Date|Time):\s*(.*?)(?: End Date:|\n|$)",
    )
    .unwrap();
    // Keep adjacent date fields separate before reading their values.
    let normalized = normalized.replace(" End Date:", "\nEnd Date:");
    let values: std::collections::BTreeMap<_, _> = fields
        .captures_iter(&normalized)
        .map(|c| (c[1].to_lowercase(), c[2].trim().to_string()))
        .collect();
    let start = values.get("start date").or_else(|| values.get("date"));
    let end = values.get("end date").or_else(|| values.get("date"));
    let clock_re = regex::Regex::new(
        r"(?i)^(\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?) (?:to|-) (\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?)$",
    )
    .unwrap();
    let clocks = values
        .get("time")
        .filter(|s| clock_re.is_match(s))
        .map(|s| extract_times(s))
        .unwrap_or_default();
    let year_re = regex::Regex::new(r"\b(\d{4})\b").unwrap();
    let date_re = regex::Regex::new(r"\b\d{1,2},? \d{4}\b").unwrap();
    let timestamp = |value: &str, end: bool| -> Result<i64, io::Error> {
        let year = year_re
            .captures(value)
            .and_then(|c| c[1].parse::<i32>().ok())
            .ok_or_else(|| io::Error::other("Labelled notice requires an explicit date year"))?;
        let date = extract_dates(&value.replace('.', ""), year)
            .first()
            .copied()
            .ok_or_else(|| io::Error::other("Invalid labelled notice date"))?;
        let clock = if clocks.len() == 2 {
            clocks.get(if end { 1 } else { 0 })
        } else {
            None
        };
        Ok(make_zoned_timestamp(date, clock, end && clock.is_none(), time_zone) as i64 * 1000)
    };
    let starts_at = start.map(|s| timestamp(s, false)).transpose()?.unwrap_or(0);
    let ends_at = end
        .filter(|s| {
            date_re.is_match(s)
                && !s.to_lowercase().contains("until further notice")
                && !s.contains("N/A")
        })
        .map(|s| timestamp(s, true))
        .transpose()?;
    if ends_at.is_some_and(|end| end < starts_at) {
        return Err(io::Error::other("Invalid labelled notice period"));
    }
    Ok(Some((starts_at, ends_at)))
}

/// Extracts only an explicit date range. Days listed after "service on" each get a range,
/// so the days between them stay clear.
fn article_date_ranges(text: &str, posted: chrono::NaiveDate) -> Vec<String> {
    let tokens: Vec<_> = text.split_whitespace().collect();
    let month = |index: usize| {
        tokens.get(index).is_some_and(|token| {
            matches!(
                token.trim_end_matches('.').to_ascii_lowercase().as_str(),
                "january"
                    | "february"
                    | "march"
                    | "april"
                    | "may"
                    | "june"
                    | "july"
                    | "august"
                    | "september"
                    | "october"
                    | "november"
                    | "december"
                    | "jan"
                    | "feb"
                    | "mar"
                    | "apr"
                    | "jun"
                    | "jul"
                    | "aug"
                    | "sep"
                    | "sept"
                    | "oct"
                    | "nov"
                    | "dec"
            )
        })
    };
    let digits = |index: usize, min: usize, max: usize| {
        tokens.get(index).is_some_and(|token| {
            let number = token.trim_end_matches([',', '.']);
            (min..=max).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_digit())
        })
    };
    let listed_day = |index: usize| {
        let start = index
            + usize::from(tokens.get(index).is_some_and(|t| {
                matches!(
                    t.trim_end_matches(',').to_ascii_lowercase().as_str(),
                    "monday"
                        | "tuesday"
                        | "wednesday"
                        | "thursday"
                        | "friday"
                        | "saturday"
                        | "sunday"
                )
            }));
        (month(start) && digits(start + 1, 1, 2))
            .then(|| (start, start + 2 + usize::from(digits(start + 2, 4, 4))))
    };
    let month_number = |token: &str| {
        let name = token.to_ascii_lowercase();
        [
            "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
        ]
        .iter()
        .position(|month| name.starts_with(month))
    };
    for index in 1..tokens.len() {
        if !tokens[index].eq_ignore_ascii_case("on")
            || !tokens[index - 1].eq_ignore_ascii_case("service")
        {
            continue;
        }
        let mut ranges = Vec::new();
        let mut listed = listed_day(index + 1);
        let mut list_year = posted.year();
        // January, posted in December, is next year's.
        let mut previous_month = (posted.month0() as usize).checked_sub(6);
        while let Some((start, end)) = listed {
            let date = tokens[start..end].join(" ");
            let date = date.trim_end_matches([',', '.']);
            let month_number = month_number(tokens[start]);
            // A list that runs from December to January crosses into the next year.
            let date = if end - start == 3 {
                list_year = date[date.len() - 4..].parse().unwrap_or(list_year);
                date.to_string()
            } else {
                if month_number < previous_month {
                    list_year += 1;
                }
                format!("{date}, {list_year}")
            };
            previous_month = month_number;
            ranges.push(format!("from {date} to {date}"));
            let joined = tokens
                .get(end)
                .is_some_and(|t| t.eq_ignore_ascii_case("and") || *t == "&");
            if !joined && !tokens[end - 1].ends_with(',') {
                break;
            }
            listed = listed_day(end + usize::from(joined));
        }
        if !ranges.is_empty() {
            return ranges;
        }
    }
    for index in 0..tokens.len() {
        if !tokens[index].eq_ignore_ascii_case("from")
            || !month(index + 1)
            || !digits(index + 2, 1, 2)
        {
            continue;
        }
        let mut end = index + 3;
        if digits(end, 4, 4) {
            end += 1;
        }
        if !tokens
            .get(end)
            .is_some_and(|t| t.eq_ignore_ascii_case("to"))
            || !month(end + 1)
            || !digits(end + 2, 1, 2)
        {
            continue;
        }
        end += 3;
        if digits(end, 4, 4) {
            end += 1;
        }
        let stated = |at: usize| {
            let number = |at: usize| tokens[at].trim_end_matches([',', '.']).parse::<i32>().ok();
            let month = month_number(tokens[at]).map_or(0, |month| month as i32 + 1);
            let year = digits(at + 2, 4, 4).then(|| number(at + 2)).flatten();
            (tokens[at], month, number(at + 1).unwrap_or(0), year)
        };
        let (first_name, first_month, first_day, first_year) = stated(index + 1);
        let last_at = end - 2 - usize::from(digits(end - 1, 4, 4));
        let (last_name, last_month, last_day, last_year) = stated(last_at);
        let crossing = i32::from((last_month, last_day) < (first_month, first_day));
        let ahead = first_month - posted.month() as i32;
        let start_year = first_year.unwrap_or(match last_year {
            Some(year) => year - crossing,
            None if ahead < -6 => posted.year() + 1,
            // A range posted after it began in December started last year.
            None if crossing == 1 && ahead > 6 => posted.year() - 1,
            None => posted.year(),
        });
        let end_year = last_year.unwrap_or(start_year + crossing);
        return vec![format!(
            "from {first_name} {first_day}, {start_year} to {last_name} {last_day}, {end_year}"
        )];
    }
    Vec::new()
}

/// The first year in which a stated month and day exists and fits. Callers offer
/// eight years, which always span a February 29.
fn year_of(
    text: &str,
    mut years: impl Iterator<Item = i32>,
    fits: impl Fn(chrono::NaiveDate) -> bool,
) -> Option<i32> {
    years.find(|year| {
        chrono::NaiveDate::parse_from_str(&format!("{text} {year}"), "%B %d %Y").is_ok_and(&fits)
    })
}

fn decode_update_cards(
    main: ElementRef<'_>,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    now_ms: i64,
    publication_reference: Option<&PublicationReference>,
) -> Result<Option<Value>, io::Error> {
    let sel = |s: &str| Selector::parse(s).unwrap();
    let cards: Vec<_> = main.select(&sel(".service-update")).collect();
    if cards.is_empty() {
        return Ok(None);
    }
    let reference = publication_reference.ok_or_else(|| {
        io::Error::other("Yearless update archive has no verified publication reference")
    })?;
    let valid_from = chrono::NaiveDate::parse_from_str(&reference.valid_from, "%Y-%m-%d")
        .map_err(|_| io::Error::other("Invalid publication reference validFrom"))?;
    let valid_through = chrono::NaiveDate::parse_from_str(&reference.valid_through, "%Y-%m-%d")
        .map_err(|_| io::Error::other("Invalid publication reference validThrough"))?;
    if !(2020..=2050).contains(&reference.publication_year)
        || valid_from > valid_through
        || valid_from.year() != reference.publication_year
        || valid_through.year() != reference.publication_year
    {
        return Err(io::Error::other("Invalid publication reference range"));
    }
    let local_date = chrono::DateTime::from_timestamp_millis(now_ms)
        .ok_or_else(|| io::Error::other("Invalid source clock"))?
        .with_timezone(time_zone)
        .date_naive();
    let date_re = regex::Regex::new(r"(?i)^([A-Za-z]+ \d{1,2}) (\d{1,2}):(\d{2})(am|pm)$").unwrap();
    let until_re = regex::Regex::new(r"(?i)\buntil\s+([A-Za-z]+\s+\d{1,2})\b").unwrap();
    let today_re = regex::Regex::new(r"(?i)\btoday\b").unwrap();
    let no_closures_re = regex::Regex::new(r"(?i)\bno closures\b").unwrap();
    let cancellation_re =
        regex::Regex::new(r"(?i)\b(cancelled|canceled|cancelling|canceling)\b").unwrap();
    let following_re = regex::Regex::new(r"(?i)\bfollowing\b").unwrap();
    let departure_clock_re = regex::Regex::new(r"(?i)\b\d{1,2}:\d{2}\s*[ap]\.?m\.?").unwrap();
    let route_list_re =
        regex::Regex::new(r"(?i)\broutes?\s+([\w\s,&/+-]+?)(?:\s+(?:are|have|will|is|were)\b|:)")
            .unwrap();
    let until_clock_re =
        regex::Regex::new(r"(?i)\buntil\s+(\d{1,2}:\d{2}\s*[ap]\.?m\.?)(?:\s|[,!?]|$)").unwrap();
    let interval_end_clock_re = regex::Regex::new(
        r"(?i)\bfrom\s+\d{1,2}:\d{2}\s*[ap]\.?m\.?(?:\s|,)[^!?]{0,100}?\bto\s+(\d{1,2}:\d{2}\s*[ap]\.?m\.?)(?:\s|[,!?]|$)",
    ).unwrap();
    let event_start_re = regex::Regex::new(
        r"(?i)\b(?:today,?\s+)?([A-Za-z]+\s+\d{1,2}),?\s+from\s+(\d{1,2}:\d{2}\s*[ap]\.?m\.?)",
    )
    .unwrap();
    let clock_re = regex::Regex::new(r"(?i)^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$").unwrap();
    let mut notices = Vec::new();
    for card in cards {
        let headings: Vec<_> = card.select(&sel("h4")).collect();
        let heading = if headings.len() == 1 {
            strip_html(&headings[0].html()).trim().to_string()
        } else {
            String::new()
        };
        let date = date_re
            .captures(&heading)
            .ok_or_else(|| io::Error::other("Invalid dated service update"))?;
        let hour: u32 = date[2].parse().unwrap_or(0);
        let minute: u32 = date[3].parse().unwrap_or(60);
        let description = card
            .select(&sel("p"))
            .map(|p| {
                notice_text(p, source)
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect::<Vec<_>>()
            .join("\n");
        // The board lists past posts, so a yearless card is its latest occurrence.
        let this_year = local_date.year();
        let card_year = year_of(&date[1], (this_year - 8..=this_year).rev(), |day| {
            day <= local_date
        });
        if description.is_empty() || !(1..=12).contains(&hour) || minute > 59 {
            return Err(io::Error::other("Invalid dated service update"));
        }
        let card_year =
            card_year.ok_or_else(|| io::Error::other("Invalid dated service update"))?;
        let card_date =
            chrono::NaiveDate::parse_from_str(&format!("{} {card_year}", &date[1]), "%B %d %Y")
                .map_err(|_| io::Error::other("Invalid dated service update"))?;
        let clock = format!("{}:{}{}", &date[2], &date[3], &date[4]);
        let posted = crate::parsers::ghd_news::parse_posted_at(
            &format!("{} {card_year} {clock}", &date[1]),
            time_zone,
            card_year,
        )
        .ok_or_else(|| io::Error::other("Invalid update publication date"))?;
        if no_closures_re.is_match(&description) {
            continue;
        }
        let until = until_re
            .captures(&description)
            .map(|capture| capture[1].to_string());
        let one_day = cancellation_re.is_match(&description)
            && following_re.is_match(&description)
            && departure_clock_re.is_match(&description);
        let end_date = if description.to_lowercase().contains("until further notice") {
            None
        } else if let Some(value) = until.clone() {
            Some(value)
        } else if today_re.is_match(&description) || one_day {
            Some(date[1].to_string())
        } else {
            None
        };
        let explicit_end_clock = until_clock_re
            .captures(&description)
            .or_else(|| interval_end_clock_re.captures(&description))
            .map(|capture| capture[1].to_string());
        let event_date = event_start_re
            .captures(&description)
            .map(|capture| capture[1].to_string());
        let event_year = event_date
            .as_deref()
            .and_then(|event| {
                year_of(event, card_year..=card_year + 8, |day| {
                    day >= card_date - chrono::Days::new(183)
                })
            })
            .unwrap_or(card_year);
        // "Until January 4" on a December card is next year's.
        let until_year = until.as_deref().map(|until| {
            year_of(until, card_year..=card_year + 8, |day| day >= card_date).unwrap_or(card_year)
        });
        let expires_at = end_date.and_then(|value| {
            if description.to_lowercase().contains("approximately") {
                return None;
            }
            let year = until_year.unwrap_or(card_year);
            let when = format!("from {value} {year} to {value} {year}");
            crate::util::time::parse_period_lexical(Some(&when), time_zone, year)
                .last()
                .and_then(|range| range.end)
                .and_then(|value| i64::try_from(value).ok())
                .map(|value| value * 1000)
        });
        let explicit_clock_expiry = explicit_end_clock
            .filter(|_| !description.to_lowercase().contains("approximately"))
            .map(|clock| -> Result<i64, io::Error> {
                let expiry_date = until
                    .as_deref()
                    .or(event_date.as_deref())
                    .unwrap_or(&date[1]);
                let date = chrono::NaiveDate::parse_from_str(
                    &format!("{expiry_date} {}", until_year.unwrap_or(event_year)),
                    "%B %d %Y",
                )
                .map_err(|_| io::Error::other("Invalid update retirement date"))?;
                let clock_match = clock_re
                    .captures(&clock)
                    .ok_or_else(|| io::Error::other("Invalid update retirement time"))?;
                let hour: u32 = clock_match[1]
                    .parse()
                    .map_err(|_| io::Error::other("Invalid update retirement time"))?;
                let minute: u32 = clock_match[2]
                    .parse()
                    .map_err(|_| io::Error::other("Invalid update retirement time"))?;
                let time = crate::util::time::ParsedTime {
                    hour,
                    minute,
                    is_pm: clock_match[3].eq_ignore_ascii_case("p"),
                };
                if !(1..=23).contains(&hour)
                    || minute > 59
                    || (hour > 12 && clock_match[3].eq_ignore_ascii_case("a"))
                {
                    return Err(io::Error::other("Invalid update retirement time"));
                }
                Ok(
                    crate::util::time::make_zoned_timestamp(date, Some(&time), false, time_zone)
                        as i64
                        * 1000,
                )
            })
            .transpose()?;
        let expires_at = explicit_clock_expiry.or(expires_at);
        let route_list = route_list_re.captures(&description);
        let routes: Vec<_> = route_names
            .iter()
            .filter(|(id, names)| {
                names.iter().any(|name| has_whole_token(&description, name))
                    || route_list
                        .as_ref()
                        .is_some_and(|list| has_whole_token(&list[1], id))
            })
            .map(|(id, _)| id.clone())
            .collect();
        let stops: Vec<_> = stop_names
            .iter()
            .filter(|(_, names)| names.iter().any(|name| has_whole_token(&description, name)))
            .map(|(id, _)| id.clone())
            .collect();
        let first = sentence_parts(&description)
            .into_iter()
            .next()
            .unwrap_or(&description)
            .trim();
        let title = format!("{heading}: {first}");
        let start_time = chrono::DateTime::from_timestamp(posted, 0)
            .ok_or_else(|| io::Error::other("Invalid update timestamp"))?
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut notice = json!({"id":format!("{source}#{}-{title}", posted * 1000),"title":title,"description":description,"routes":routes,"start_time":start_time});
        if let Some(event) = event_start_re.captures(&description) {
            let start = crate::parsers::ghd_news::parse_posted_at(
                &format!("{} {event_year} {}", &event[1], &event[2]),
                time_zone,
                event_year,
            )
            .ok_or_else(|| io::Error::other("Invalid update service start"))?;
            notice["activePeriod"] = json!({"start":chrono::DateTime::from_timestamp(start, 0).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)});
        }
        if let Some(ends_at) = expires_at {
            notice["expires_at"] = json!(
                chrono::DateTime::from_timestamp_millis(ends_at)
                    .unwrap()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            );
        }
        if !stops.is_empty() {
            notice["stops"] = json!(stops);
            notice["targets"] = json!(
                stops
                    .iter()
                    .flat_map(|stop| if routes.is_empty() {
                        vec![json!({"stopId":stop})]
                    } else {
                        routes
                            .iter()
                            .map(|route| json!({"stopId":stop,"routeId":route}))
                            .collect()
                    })
                    .collect::<Vec<_>>()
            );
        }
        notices.push(notice);
    }
    Ok(Some(json!(notices)))
}

fn decode_route_list_article(
    main: ElementRef<'_>,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
) -> Result<Option<Value>, io::Error> {
    use chrono::Datelike;
    let sel = |s: &str| Selector::parse(s).unwrap();
    let Some(header) = main.select(&sel(".blog-post__header")).next() else {
        return Ok(None);
    };
    let article = header
        .parent()
        .and_then(ElementRef::wrap)
        .filter(|e| e.value().name() == "article")
        .ok_or_else(|| io::Error::other("Invalid article structure"))?;
    let publication = article
        .select(&sel(".date"))
        .next()
        .map(|e| strip_html(&e.html()))
        .ok_or_else(|| io::Error::other("Missing article date"))?;
    let posted = chrono::NaiveDate::parse_from_str(&publication, "%b %d, %Y")
        .or_else(|_| chrono::NaiveDate::parse_from_str(&publication, "%B %d, %Y"))
        .map_err(|_| io::Error::other("Invalid article date"))?;
    let items: Vec<_> = article
        .select(&sel("ul:not(.wp-block-social-links) > li"))
        .collect();
    if items.is_empty() {
        return Err(io::Error::other("Missing article notices"));
    }
    let range_re = regex::Regex::new(
        r"(?i)\bfrom\s+([A-Za-z]+\s+\d{1,2})\s+to\s+(approximately\s+)?([A-Za-z]+\s+\d{1,2})",
    )
    .unwrap();
    let single_re = regex::Regex::new(
        r"(?i)\b(?:starting|starts service on|ends service on)\s+([A-Za-z]+\s+\d{1,2})",
    )
    .unwrap();
    let mut notices = Vec::new();
    for item in items {
        let description = strip_html(&item.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let (title, _) = description
            .split_once(':')
            .ok_or_else(|| io::Error::other("Unrecognized article notice scope"))?;
        let title = title.trim();
        let routes: Vec<_> = route_names
            .iter()
            .filter(|(_, names)| names.iter().any(|name| has_whole_token(title, name)))
            .map(|(id, _)| id.clone())
            .collect();
        if routes.is_empty() {
            return Err(io::Error::other("Unrecognized article notice scope"));
        }
        let range = range_re.captures(&description);
        let single = single_re.captures(&description);
        let start = range
            .as_ref()
            .and_then(|m| m.get(1))
            .or_else(|| single.as_ref().and_then(|m| m.get(1)))
            .ok_or_else(|| io::Error::other("Article notice lacks a readable start date"))?
            .as_str();
        let end = range
            .as_ref()
            .and_then(|m| m.get(3))
            .map_or(start, |m| m.as_str());
        let stated = article_date_ranges(&format!("from {start} to {end}"), posted);
        let period = crate::util::time::parse_period_lexical(
            stated.first().map(String::as_str),
            time_zone,
            posted.year(),
        );
        let mut start = period[0]
            .start
            .ok_or_else(|| io::Error::other("Invalid article period"))?;
        let end = period[0]
            .end
            .ok_or_else(|| io::Error::other("Invalid article period"))?;
        if end < start {
            return Err(io::Error::other("Reversed article period"));
        }
        if description.to_lowercase().contains("ends service on") {
            start = end + 1;
        }
        let mut notice = json!({"id":format!("{source}#{}-{title}", start * 1000),"title":title,"description":description,"routes":routes,"start_time":chrono::DateTime::from_timestamp(start as i64, 0).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs,true)});
        if range.as_ref().is_some_and(|m| m.get(2).is_none()) {
            notice["expires_at"] = json!(
                chrono::DateTime::from_timestamp(end as i64, 0)
                    .unwrap()
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            );
        }
        notices.push(notice);
    }
    Ok(Some(json!(notices)))
}

fn decode_published_article(
    main: ElementRef<'_>,
    source: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
) -> Result<Option<Value>, io::Error> {
    use chrono::Datelike;
    let meta_sel = Selector::parse(".gs-news-details-meta").unwrap();
    let Some(meta) = main.select(&meta_sel).next() else {
        return Ok(None);
    };
    let date_sel = Selector::parse(".gs-news-details-date").unwrap();
    let title_sel = Selector::parse("h1").unwrap();
    let publication = meta
        .select(&date_sel)
        .next()
        .ok_or_else(|| io::Error::other("Incomplete news article"))?;
    let title = main
        .select(&title_sel)
        .next()
        .map(|e| strip_html(&e.html()))
        .ok_or_else(|| io::Error::other("Incomplete news article"))?;
    let body = meta
        .next_siblings()
        .filter_map(ElementRef::wrap)
        .next()
        .filter(|e| e.value().classes().any(|c| c == "usn_cmp_text"))
        .ok_or_else(|| io::Error::other("Incomplete news article"))?;
    let blocks = Selector::parse("p, li, h2, h3, h4").unwrap();
    let paragraphs: Vec<String> = body
        .select(&blocks)
        .filter(|block| {
            !block
                .ancestors()
                .skip(1)
                .filter_map(ElementRef::wrap)
                .any(|p| {
                    matches!(
                        p.value().name(),
                        "p" | "li"
                            | "h2"
                            | "h3"
                            | "h4"
                            | "nav"
                            | "footer"
                            | "aside"
                            | "script"
                            | "style"
                    )
                })
        })
        .map(|b| {
            notice_text(b, source)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|s| !s.is_empty())
        .collect();
    let description = paragraphs.join("\n");
    if title.is_empty() || !has_notice_text(&format!("{title} {description}")) {
        return Err(io::Error::other("Article is not a service notice"));
    }
    let date_text = strip_html(&publication.html());
    let posted = chrono::NaiveDate::parse_from_str(&date_text, "%b %d, %Y")
        .or_else(|_| chrono::NaiveDate::parse_from_str(&date_text, "%B %d, %Y"))
        .or_else(|_| chrono::NaiveDate::parse_from_str(&date_text, "%A, %B %d, %Y"))
        .or_else(|_| chrono::NaiveDate::parse_from_str(&date_text, "%A, %b %d, %Y"))
        .map_err(|_| io::Error::other("Invalid article publication date"))?;
    let period_texts = paragraphs
        .iter()
        .map(|line| article_date_ranges(line, posted))
        .find(|ranges| !ranges.is_empty())
        .ok_or_else(|| io::Error::other("Article has no stated retirement"))?;
    let routes: Vec<_> = route_names
        .iter()
        .filter(|(_, names)| {
            names
                .iter()
                .any(|name| has_whole_token(&format!("{title} {description}"), name))
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut notices = Vec::new();
    for period_text in &period_texts {
        let period =
            crate::util::time::parse_period_lexical(Some(period_text), time_zone, posted.year());
        let start = period[0]
            .start
            .ok_or_else(|| io::Error::other("Article requires a stated period"))?;
        let end = period[0]
            .end
            .ok_or_else(|| io::Error::other("Article requires a stated retirement"))?;
        if end < start {
            return Err(io::Error::other("Article period ends before it starts"));
        }
        let mut notice = json!({"id": format!("{source}#{}-{title}", start * 1000), "title": title, "description": description, "routes": routes,
      "start_time": chrono::DateTime::from_timestamp(start as i64, 0).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
      "expires_at": chrono::DateTime::from_timestamp(end as i64, 0).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)});
        if !stop_names.is_empty() {
            let stations: Vec<_> = stop_names
                .iter()
                .filter(|(_, names)| {
                    names.iter().any(|name| {
                        has_whole_token(&title, name)
                            || ["Station", "Terminal"].iter().any(|kind| {
                                has_whole_token(&description, &format!("{name} {kind}"))
                            })
                    })
                })
                .map(|(id, _)| id.clone())
                .collect();
            notice["stops"] = json!(stations);
            notice["targets"] = json!(
                stations
                    .iter()
                    .map(|stop| json!({"stopId": stop}))
                    .collect::<Vec<_>>()
            );
        }
        notices.push(notice);
    }
    Ok(Some(json!(notices)))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
    stop_names: &std::collections::BTreeMap<String, Vec<String>>,
    time_zone: &crate::util::zone::Zone,
    declarations: SourceDeclarations<'_>,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = client
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    if !declarations.notice_sections.is_empty() {
        let document = decode_notice_sections(
            &html,
            url,
            route_names,
            declarations.notice_sections,
            declarations.notice_section_wrappers,
        )
        .map_err(|_| crate::upstream::Failure::Decode)?;
        return Ok(ScrapeOutcome {
            bytes: Bytes::from(serde_json::to_vec(&document)?),
            partial: false,
            content_type: "application/json",
        });
    }
    if super::municipal_news::decode(&html, url, now_ms, time_zone)?.is_some() {
        return super::municipal_news::scrape(client, &html, url, now_ms, time_zone).await;
    }
    let featured = featured_urls(&html, url)?;
    let urls = if featured.is_some() {
        featured.clone()
    } else {
        super::linked_service_notices::index_urls(&html, url)?
    };
    if let Some(urls) = urls {
        let mut notices = if featured.is_some() {
            featured_body(
                &html,
                url,
                route_names,
                stop_names,
                time_zone,
                now_ms,
                declarations,
            )?
            .as_array()
            .cloned()
            .ok_or_else(|| io::Error::other("Invalid featured body"))?
        } else {
            Vec::new()
        };
        let mut partial = urls.len() > 9;
        for page in urls.into_iter().take(9) {
            let result = async {
                let html = client
                    .get(&page)
                    .send()
                    .await?
                    .error_for_status()?
                    .text()
                    .await?;
                super::linked_service_notices::decode_detail(
                    &html,
                    &page,
                    time_zone,
                    route_names,
                    stop_names,
                )?
                .ok_or_else(|| io::Error::other("Missing linked advisory detail"))
                .map_err(|error| Box::new(error) as Box<dyn Error + Send + Sync>)
            }
            .await;
            match result {
                Ok(Value::Array(values)) => notices.extend(values),
                _ => partial = true,
            }
        }
        let mut notices = Value::Array(notices);
        flag_published_stop_labels(&mut notices, stop_names);
        return Ok(ScrapeOutcome {
            bytes: Bytes::from(serde_json::to_vec(&notices)?),
            partial,
            content_type: "application/json",
        });
    }
    let document =
        decode_with_reference(&html, url, route_names, stop_names, time_zone, declarations)
            .map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&document)?),
        partial: false,
        content_type: "application/json",
    })
}

fn sentence_parts(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for (index, character) in text.char_indices() {
        let end = index + character.len_utf8();
        if character == '\n'
            || (matches!(character, '.' | '!' | '?')
                && text[end..].chars().next().is_some_and(char::is_whitespace))
        {
            parts.push(&text[start..end]);
            start = end;
        }
    }
    parts.push(&text[start..]);
    parts
}

fn date_key(text: &str) -> String {
    text.to_lowercase()
        .split(|character: char| {
            character.is_whitespace() || matches!(character, ',' | '-' | '–' | '—')
        })
        .filter(|word| {
            !word.is_empty()
                && ![
                    "monday",
                    "tuesday",
                    "wednesday",
                    "thursday",
                    "friday",
                    "saturday",
                    "sunday",
                ]
                .contains(word)
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// AEM notices occupy bounded text/banner components and labelled outage tables.
fn component_notices(html: &str) -> Result<Option<String>, io::Error> {
    let document = Html::parse_document(html);
    let selector = |value: &str| Selector::parse(value).unwrap();
    let Some(main) = document.select(&selector(".maincontentparct")).next() else {
        return Ok(None);
    };
    let plain = |element: ElementRef<'_>| {
        strip_html(&element.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut notices: Vec<(String, String)> = Vec::new();
    for component in main.select(&selector(".alert-body, .text.parbase")) {
        let Some(heading) = component.select(&selector("h2, h3, h4")).next() else {
            continue;
        };
        let title = plain(
            component
                .select(&selector(".title-text"))
                .next()
                .unwrap_or(heading),
        );
        if !has_notice_text(&title) {
            continue;
        }
        let body = component
            .children()
            .map(|node| {
                if node.id() == heading.id() {
                    return String::new();
                }
                if let Some(element) = ElementRef::wrap(node) {
                    if element.value().name() == "a" {
                        format!("<p>{}</p>", element.html())
                    } else {
                        element.html()
                    }
                } else if let Node::Text(value) = node.value() {
                    value.to_string()
                } else {
                    String::new()
                }
            })
            .collect::<String>();
        if strip_html(&body).trim().is_empty() {
            continue;
        }
        notices.push((title, body));
    }
    let mut equipment = None;
    for element in main.select(&selector("h2, h3, h4, table")) {
        if element.value().name() != "table" {
            equipment = match plain(element).to_lowercase().as_str() {
                "planned elevator outages" => Some("elevator"),
                "planned escalator outages" => Some("escalator"),
                _ => None,
            };
            continue;
        }
        let Some(equipment) = equipment else {
            continue;
        };
        let rows: Vec<_> = element.select(&selector("tr")).collect();
        let cells = |row: ElementRef<'_>| {
            row.children()
                .filter_map(ElementRef::wrap)
                .filter(|c| matches!(c.value().name(), "td" | "th"))
                .map(plain)
                .collect::<Vec<_>>()
        };
        let headers = rows.first().map(|row| cells(*row)).unwrap_or_default();
        if rows.len() < 2
            || !headers.iter().any(|h| h == "Outage Start Date")
            || !headers.iter().any(|h| h == "Expected In-Service Date")
        {
            return Err(io::Error::other("Unrecognized outage table"));
        }
        for row in rows.iter().skip(1) {
            let values: Vec<_> = cells(*row)
                .into_iter()
                .map(|value| {
                    for prefix in [
                        "Location:",
                        "Direction:",
                        "Outage Start Date:",
                        "Expected In-Service Date:",
                    ] {
                        if let Some(rest) = value.strip_prefix(prefix) {
                            return rest.trim().to_string();
                        }
                    }
                    value
                })
                .collect();
            if values.len() != headers.len() || values.iter().any(|v| v.is_empty()) {
                return Err(io::Error::other("Incomplete outage row"));
            }
            let location = &values[0];
            let start = &values[headers
                .iter()
                .position(|h| h == "Outage Start Date")
                .unwrap()];
            let end = &values[headers
                .iter()
                .position(|h| h == "Expected In-Service Date")
                .unwrap()];
            let period_key = date_key(&format!("{start} - {end}"));
            if notices.iter().any(|(title, _)| {
                has_whole_token(title, location)
                    && has_whole_token(title, equipment)
                    && date_key(if title.contains('|') {
                        title.rsplit('|').next().unwrap()
                    } else {
                        title.split(':').next().unwrap()
                    }) == period_key
            }) {
                continue;
            }
            let suffix = if has_whole_token(location, equipment) {
                String::new()
            } else {
                format!(" {equipment}")
            };
            let title = format!("{location}{suffix} outage | {start} - {end}");
            let body = values
                .iter()
                .enumerate()
                .map(|(index, value)| {
                    format!("<p>{}: {}</p>", escape(&headers[index]), escape(value))
                })
                .collect::<String>();
            notices.push((title, body));
        }
    }
    Ok(Some(format!(
        "<main>{}{}</main>",
        // Banners and asides are scoped callouts, so only body text may clear the board.
        main.select(&selector(".text.parbase p"))
            .find(|node| {
                CLEAR_STATEMENT.is_match(&plain(*node))
                    && !node
                        .ancestors()
                        .filter_map(ElementRef::wrap)
                        .take_while(|ancestor| ancestor.id() != main.id())
                        .any(|ancestor| {
                            matches!(
                                ancestor.value().name(),
                                "nav" | "footer" | "aside" | "script" | "style"
                            ) || ancestor
                                .value()
                                .has_class("alert-body", scraper::CaseSensitivity::CaseSensitive)
                        })
            })
            .map(|node| format!("<p>{}</p>", escape(&plain(node))))
            .unwrap_or_default(),
        notices
            .iter()
            .map(|(title, body)| format!("<h3>{}</h3>{body}<hr>", escape(title)))
            .collect::<String>()
    )))
}

/// An empty disclosure set under an advisory heading is the quiet board, returned as "".
fn disclosure_accordion_notices(html: &str) -> Result<Option<String>, io::Error> {
    let document = Html::parse_document(html);
    let selector = |value| Selector::parse(value).unwrap();
    let plain = |element: ElementRef<'_>| {
        strip_html(&element.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let escape = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let has_class =
        |element: ElementRef<'_>, name: &str| element.value().classes().any(|class| class == name);
    let incomplete = || io::Error::other("Incomplete disclosure notice");
    let mut boards = 0;
    let mut notices = Vec::new();
    for board in document.select(&selector(".accordion")) {
        let Some(set) = board
            .children()
            .filter_map(ElementRef::wrap)
            .find(|child| has_class(*child, "accordSet"))
        else {
            continue;
        };
        let Some(heading) = board.prev_siblings().find_map(ElementRef::wrap) else {
            continue;
        };
        let heading_text = plain(heading);
        let lower = heading_text.to_lowercase();
        if !matches!(heading.value().name(), "h2" | "h3" | "h4")
            || (!has_notice_text(&heading_text)
                && !lower
                    .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .any(|word| word == "detours" || word == "closures"))
        {
            continue;
        }
        boards += 1;
        let buttons: Vec<_> = set.select(&selector("button")).collect();
        let panels: Vec<_> = set.select(&selector(".accordCnt")).collect();
        if buttons.is_empty() && !plain(set).is_empty() {
            return Err(io::Error::other("Unrecognized disclosure board content"));
        }
        if buttons.len() != panels.len() {
            return Err(incomplete());
        }
        for button in buttons {
            let controls = button.value().attr("aria-controls");
            let panel = panels
                .iter()
                .find(|panel| controls.is_some() && panel.value().attr("id") == controls)
                .ok_or_else(incomplete)?;
            let title = plain(button);
            if title.is_empty() || plain(*panel).is_empty() {
                return Err(incomplete());
            }
            notices.push(format!(
                "<h3>{}</h3>{}<hr>",
                escape(&title),
                panel.inner_html()
            ));
        }
    }
    Ok(match (boards, notices.is_empty()) {
        (0, _) => None,
        (_, true) => Some(String::new()),
        (_, false) => Some(format!("<main>{}</main>", notices.join(""))),
    })
}

/// Marks a heading whose board already established it as a notice.
const LISTED_NOTICE: &str = "data-listed-notice";

/// Accordion groups list one notice per item under an advisory heading.
/// A titled group with no item list is the quiet board, returned as "".
fn accordion_group_notices(html: &str) -> Result<Option<String>, io::Error> {
    let document = Html::parse_document(html);
    let selector = |value| Selector::parse(value).unwrap();
    let plain = |element: ElementRef<'_>| {
        strip_html(&element.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let escape = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let has_class =
        |element: ElementRef<'_>, name: &str| element.value().classes().any(|class| class == name);
    let incomplete = || io::Error::other("Incomplete accordion group notice");
    let mut boards = 0;
    let mut notices = Vec::new();
    for group in document.select(&selector(".o-accordion-group")) {
        let children: Vec<_> = group.children().filter_map(ElementRef::wrap).collect();
        let Some(heading) = children
            .iter()
            .find(|child| has_class(**child, "o-accordion-group__title"))
        else {
            continue;
        };
        let heading_text = plain(*heading);
        let lower = heading_text.to_lowercase();
        if !matches!(heading.value().name(), "h2" | "h3" | "h4")
            || (!has_notice_text(&heading_text)
                && !lower
                    .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .any(|word| matches!(word, "detours" | "closures" | "impacts")))
        {
            continue;
        }
        boards += 1;
        let Some(list) = children
            .iter()
            .find(|child| has_class(**child, "o-accordion-group__list"))
        else {
            // A quiet board has no item markup at all; moved or renamed items must not read as all-clear.
            let has_items = group.select(&selector("*")).any(|node| {
                node.value().name() == "button"
                    || node.value().classes().any(|class| {
                        class.starts_with("m-accordion")
                            || class.starts_with("o-accordion-group__list")
                    })
            });
            if has_items {
                return Err(io::Error::other("Unrecognized accordion group content"));
            }
            continue;
        };
        let rows: Vec<_> = list.children().filter_map(ElementRef::wrap).collect();
        if rows.is_empty() || rows.iter().any(|row| row.value().name() != "li") {
            return Err(io::Error::other("Unrecognized accordion group content"));
        }
        for row in rows {
            let trigger = row
                .select(&selector("button.m-accordion__trigger"))
                .next()
                .ok_or_else(incomplete)?;
            let content = row
                .select(&selector(".m-accordion__content"))
                .next()
                .ok_or_else(incomplete)?;
            let title = plain(trigger);
            if title.is_empty() || plain(content).is_empty() {
                return Err(incomplete());
            }
            notices.push(format!(
                "<h3 {LISTED_NOTICE}>{}</h3>{}<hr>",
                escape(&title),
                content.inner_html()
            ));
        }
    }
    Ok(match (boards, notices.is_empty()) {
        (0, _) => None,
        (_, true) => Some(String::new()),
        (_, false) => Some(format!("<main>{}</main>", notices.join(""))),
    })
}

fn accordion_notices(html: &str) -> Result<Option<String>, io::Error> {
    let document = Html::parse_document(html);
    let selector = |value| Selector::parse(value).unwrap();
    let plain = |element: ElementRef<'_>| {
        strip_html(&element.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let escape = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut notices = Vec::new();
    for board in document.select(&selector(".accordion-module")) {
        let Some(heading) = board.select(&selector("h2, h3, h4")).next() else {
            continue;
        };
        if !has_notice_text(&plain(heading))
            && !plain(heading)
                .to_lowercase()
                .split_whitespace()
                .any(|word| word == "closures")
        {
            continue;
        }
        for section in board.select(&selector(".accordion__section")) {
            let title = section
                .select(&selector(".accordion__section__title"))
                .next()
                .ok_or_else(|| io::Error::other("Incomplete accordion notice"))?;
            let body = section
                .select(&selector(".accordion__section__content"))
                .next()
                .ok_or_else(|| io::Error::other("Incomplete accordion notice"))?;
            let title = plain(title);
            let text = plain(body);
            if title.is_empty() || text.is_empty() {
                return Err(io::Error::other("Incomplete accordion notice"));
            }
            let normalized = text.to_lowercase();
            let normalized = normalized.trim_end_matches('.');
            if ["detours", "service alerts", "closures"]
                .iter()
                .any(|kind| {
                    ["in effect", "at this time"].iter().any(|end| {
                        normalized == format!("no {kind} {end}")
                            || normalized == format!("no general {kind} {end}")
                    })
                })
            {
                continue;
            }
            notices.push(format!("<h3>{}</h3>{}<hr>", escape(&title), body.html()));
        }
    }
    Ok(if notices.is_empty() {
        None
    } else {
        Some(format!("<main>{}</main>", notices.join("")))
    })
}

fn closed_stop_targets(
    block: ElementRef<'_>,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
) -> Vec<Value> {
    let plain = |element: ElementRef<'_>| {
        strip_html(&element.html())
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut text = plain(block);
    let tag = block.value().name();
    if tag == "tr" {
        let Some(table) = block
            .ancestors()
            .filter_map(ElementRef::wrap)
            .find(|node| node.value().name() == "table")
        else {
            return Vec::new();
        };
        let Some(cell) = block
            .children()
            .filter_map(ElementRef::wrap)
            .find(|node| node.value().name() == "td")
        else {
            return Vec::new();
        };
        text = plain(cell);
        if !table
            .select(&Selector::parse("th").unwrap())
            .any(|header| plain(header).eq_ignore_ascii_case("closed bus stops:"))
        {
            // A `Stop | Status` table whose rows lead with the feed stop ID: `8737: King Street`.
            let Some(header_row) = table.select(&Selector::parse("tr").unwrap()).next() else {
                return Vec::new();
            };
            let header = header_row
                .children()
                .filter_map(ElementRef::wrap)
                .find(|node| matches!(node.value().name(), "td" | "th"));
            if header_row.id() == block.id()
                || !header.is_some_and(|header| {
                    matches!(plain(header).to_lowercase().as_str(), "stop" | "stops")
                })
            {
                return Vec::new();
            }
            let Some((id, _)) = text.split_once(':') else {
                return Vec::new();
            };
            let letters = id.trim_end_matches(|c: char| c.is_ascii_digit());
            if letters.len() == id.len() || !letters.chars().all(|c| c.is_ascii_alphabetic()) {
                return Vec::new();
            }
            return stop_targets(id.to_owned(), &text, route_names);
        }
    } else if tag == "li" {
        if !text.to_lowercase().starts_with("bus stop #")
            || !text.to_lowercase().contains(" - route")
        {
            return Vec::new();
        }
    } else if tag != "p" {
        return Vec::new();
    }
    let lower = text.to_lowercase();
    let Some(at) = lower.find("bus stop #") else {
        return Vec::new();
    };
    let id: String = text[at + "bus stop #".len()..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    if id.is_empty() {
        return Vec::new();
    }
    let after_stop = &lower[at + "bus stop #".len() + id.len()..];
    if tag == "p"
        && ![
            "will be closed",
            "will be temporarily closed",
            "is closed",
            "is temporarily closed",
            "are closed",
            "are temporarily closed",
        ]
        .iter()
        .any(|phrase| has_whole_token(after_stop, phrase))
    {
        return Vec::new();
    }
    stop_targets(id, &text, route_names)
}

fn stop_targets(
    id: String,
    text: &str,
    route_names: &std::collections::BTreeMap<String, Vec<String>>,
) -> Vec<Value> {
    let text = with_route_lists(text);
    let routes: Vec<_> = route_names
        .iter()
        .filter(|(_, names)| names.iter().any(|name| has_whole_token(&text, name)))
        .map(|(id, _)| id)
        .collect();
    if routes.is_empty() {
        vec![json!({"stopId": id})]
    } else {
        routes
            .into_iter()
            .map(|route| json!({"stopId": id, "routeId": route}))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_matches_the_shared_parity_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/heading-service-notices/contract.json"
        ))
        .unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let publication_reference: Option<PublicationReference> = entry
                .get("publicationReference")
                .and_then(|reference| serde_json::from_value(reference.clone()).ok());
            let clear_statement_names: Vec<String> = serde_json::from_value(
                entry
                    .get("clearStatementNames")
                    .cloned()
                    .unwrap_or(json!([])),
            )
            .unwrap();
            let notice_sections: Vec<String> =
                serde_json::from_value(entry.get("noticeSections").cloned().unwrap_or(json!([])))
                    .unwrap();
            let result = decode_at(
                entry["html"].as_str().unwrap(),
                "https://example.test/board",
                &serde_json::from_value(entry.get("routeNames").cloned().unwrap_or(json!({})))
                    .unwrap(),
                &serde_json::from_value(entry.get("stopNames").cloned().unwrap_or(json!({})))
                    .unwrap(),
                &entry
                    .get("timeZone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC")
                    .parse()
                    .unwrap(),
                entry.get("now").and_then(Value::as_i64).unwrap_or(1234),
                SourceDeclarations {
                    publication_reference: publication_reference.as_ref(),
                    clear_statement_names: &clear_statement_names,
                    notice_sections: &notice_sections,
                    notice_section_wrappers: entry["noticeSectionWrappers"] == true,
                },
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
            } else {
                let mut expected: Vec<_> = entry["notices"].as_array().unwrap().iter().map(|notice| json!({
                    "id": format!("https://example.test/board#{}", notice["title"].as_str().unwrap()),
                    "title": notice["title"], "description": notice["description"], "routes": notice.get("routeIds").cloned().unwrap_or(json!([])), "start_time": "1970-01-01T00:00:00Z"
                })).collect();
                for (notice, wanted) in expected
                    .iter_mut()
                    .zip(entry["notices"].as_array().unwrap())
                {
                    if let Some(posted_at) = wanted
                        .get("updatedAt")
                        .or_else(|| wanted.get("startsAt"))
                        .and_then(Value::as_i64)
                    {
                        notice["id"] = json!(format!(
                            "https://example.test/board#{posted_at}-{}",
                            wanted["title"].as_str().unwrap()
                        ));
                        notice["start_time"] = json!(
                            chrono::DateTime::from_timestamp_millis(posted_at)
                                .unwrap()
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                        );
                    }
                }
                for (notice, wanted) in expected
                    .iter_mut()
                    .zip(entry["notices"].as_array().unwrap())
                {
                    if wanted.get("updatedAt").is_some()
                        && wanted.get("startsAt") != wanted.get("updatedAt")
                    {
                        let start = wanted["startsAt"].as_i64().unwrap();
                        notice["activePeriod"] = json!({"start":chrono::DateTime::from_timestamp_millis(start).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)});
                    }
                }
                for (notice, wanted) in expected
                    .iter_mut()
                    .zip(entry["notices"].as_array().unwrap())
                {
                    for (key, raw_key) in [
                        ("effect", "effect"),
                        ("tripScoped", "tripScoped"),
                        ("stopScoped", "stopScoped"),
                        ("affectedStations", "stops"),
                        ("targets", "targets"),
                    ] {
                        if let Some(value) = wanted.get(key) {
                            notice[raw_key] = value.clone();
                        }
                    }
                    if let Some(periods) = wanted.get("activePeriods").and_then(Value::as_array) {
                        let iso = |period: &Value, key: &str| {
                            chrono::DateTime::from_timestamp_millis(period[key].as_i64().unwrap())
                                .unwrap()
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                        };
                        notice["activePeriods"] = periods
                            .iter()
                            .map(|p| json!({"start":iso(p, "startsAt"),"end":iso(p, "endsAt")}))
                            .collect();
                    }
                    if let Some(id) = wanted.get("id") {
                        notice["id"] = id.clone();
                    }
                    if let Some(start) = wanted.get("periodStartsAt").and_then(Value::as_i64) {
                        notice["start_time"] = json!(
                            chrono::DateTime::from_timestamp_millis(start)
                                .unwrap()
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                        );
                    }
                    if let Some(ends_at) = wanted.get("endsAt").and_then(Value::as_i64) {
                        notice["expires_at"] = json!(
                            chrono::DateTime::from_timestamp_millis(ends_at)
                                .unwrap()
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                        );
                    }
                }
                if entry.get("stopNames").is_some() {
                    for (notice, wanted) in expected
                        .iter_mut()
                        .zip(entry["notices"].as_array().unwrap())
                    {
                        notice["stops"] =
                            wanted.get("affectedStations").cloned().unwrap_or(json!([]));
                        notice["targets"] = wanted.get("targets").cloned().unwrap_or(json!([]));
                    }
                }
                assert_eq!(result.unwrap(), json!(expected), "{}", entry["name"]);
            }
        }
    }
}
