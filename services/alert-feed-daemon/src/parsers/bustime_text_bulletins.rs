//! BusTime's text pages, the twin of Core's `bustimeTextBulletins.ts` and its adapter.

use std::collections::HashMap;
use std::future::Future;
use std::io;

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use regex::Regex;
use serde_json::{Value, json};
use tokio::task::JoinSet;

use super::strip_html::{is_js_space, strip_html};

const CONCURRENCY: usize = 4;
/// The characters `encodeURIComponent` leaves alone.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub struct Bulletin {
    pub subject: String,
    pub network_wide: bool,
    /// Route codes from `Sy84 [Mattydale]`, empty where the line says anything else.
    pub codes: Vec<String>,
    pub details: String,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn regex(pattern: &str) -> io::Result<Regex> {
    Regex::new(pattern).map_err(|_| invalid("Invalid BusTime pattern"))
}

fn text(html: &str) -> io::Result<String> {
    let lines = regex(r"(?i)<br\s*/?>")?.replace_all(html, "\n");
    Ok(strip_html(&lines).trim_matches(is_js_space).to_string())
}

/// The bulletin names a text board lists for one stop. A page that doesn't name that stop throws
/// rather than reading as no bulletins.
pub fn parse_board(html: &str, stop_id: &str) -> io::Result<Vec<String>> {
    let stop: String = stop_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if !regex(&format!(r"Selected Stop #:\s*{stop}\s*<"))?.is_match(html) {
        return Err(invalid("BusTime text board does not name the stop"));
    }
    let link = regex(
        r#"href="servicebulletindetail\.jsp(?:;jsessionid=[^?"]*)?\?serviceBulletinName=([^&"]*)"#,
    )?;
    let mut names = Vec::new();
    let mut listed = 0;
    for found in link.captures_iter(html) {
        listed += 1;
        let query = found[1].replace('+', " ");
        let name = percent_decode_str(&query).decode_utf8_lossy();
        let name = name.trim_matches(is_js_space).to_string();
        if name.is_empty() {
            return Err(invalid("Unreadable BusTime bulletin list"));
        }
        if !names.contains(&name) {
            names.push(name);
        }
    }
    if listed == 0 && html.contains("Service Bulletins:") {
        return Err(invalid("Unreadable BusTime bulletin list"));
    }
    Ok(names)
}

pub fn parse_bulletin(html: &str) -> io::Result<Bulletin> {
    let page = regex(
        r"<strong>Subject:\s*</strong>([\s\S]*?)</p>[\s\S]*?<strong>Affected Service:</strong></td>\s*<td>([\s\S]*?)</td>\s*</tr>\s*</table>\s*(?:<table>\s*<tr>\s*<td>([\s\S]*?)</td>\s*</tr>\s*</table>)?\s*<hr\s*/>",
    )?;
    let unreadable = || invalid("Unreadable BusTime bulletin");
    let found = page.captures(html).ok_or_else(unreadable)?;
    let subject = text(&found[1])?;
    if subject.is_empty() {
        return Err(unreadable());
    }
    let affected = text(&found[2])?;
    let entry = regex(r"([A-Za-z0-9]+)\s*\[[^\]]*\]")?;
    let unread = entry
        .replace_all(&affected, "")
        .chars()
        .any(|c| !(is_js_space(c) || c == ',' || c == ';'));
    let codes = if unread {
        Vec::new()
    } else {
        entry
            .captures_iter(&affected)
            .map(|code| code[1].to_uppercase())
            .collect()
    };
    Ok(Bulletin {
        subject,
        network_wide: regex(r"(?i)^system-?wide$")?.is_match(&affected),
        codes,
        details: text(found.get(3).map_or("", |m| m.as_str()))?,
    })
}

/// The `sb` records the BusTime JSON parser reads, scoped as Core's `busTimeTextRecords` scopes them.
pub fn records(
    listed: &[(String, Vec<String>)],
    bulletins: &HashMap<String, Bulletin>,
    route_ids: &HashMap<String, String>,
) -> io::Result<Value> {
    let detour = regex(r"(?i)^\s*detour\b")?;
    Ok(listed
        .iter()
        .map(|(name, routes)| {
            let bulletin = bulletins.get(name);
            let subject = bulletin.map_or(name.as_str(), |b| b.subject.as_str());
            let details = bulletin
                .map(|b| b.details.as_str())
                .filter(|d| !d.is_empty())
                .unwrap_or(subject);
            let named: Option<Vec<&String>> = bulletin
                .filter(|b| !b.codes.is_empty())
                .and_then(|b| b.codes.iter().map(|code| route_ids.get(code)).collect());
            let affected: Vec<&String> = named.unwrap_or_else(|| routes.iter().collect());
            let services: Vec<Value> = if bulletin.is_some_and(|b| b.network_wide) {
                Vec::new()
            } else {
                affected.iter().map(|rt| json!({ "rt": rt })).collect()
            };
            json!({"sb": {
                "nm": name,
                "sbj": subject,
                "dtl": details,
                "efct": detour.is_match(subject).then_some("Detour"),
                "srvc": services,
            }})
        })
        .collect())
}

/// Runs `fetch` over the URLs, four at a time, keeping their order. A failed read is `None`.
async fn fetch_all<F, Fut>(urls: Vec<String>, fetch: &F) -> Vec<Option<String>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Option<String>> + Send + 'static,
{
    let mut pages: Vec<Option<String>> = urls.iter().map(|_| None).collect();
    let mut running = JoinSet::new();
    for (index, url) in urls.into_iter().enumerate() {
        if running.len() == CONCURRENCY
            && let Some(Ok((done, page))) = running.join_next().await
        {
            pages[done] = page;
        }
        let read = fetch(url);
        running.spawn(async move { (index, read.await) });
    }
    while let Some(done) = running.join_next().await {
        if let Ok((index, page)) = done {
            pages[index] = page;
        }
    }
    pages
}

/// One board per route, then one page per bulletin. More than half the boards unreadable fails;
/// any other unread page leaves the read `partial`. Returns the `sb` records and that flag.
/// The daemon keeps no last good page, so a failed route adds nothing until it reads again.
pub async fn scrape_bustime_text_bulletins<F, Fut>(
    board_url: &str,
    route_stops: &[(String, String)],
    fetch: F,
) -> io::Result<(Value, bool)>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Option<String>> + Send + 'static,
{
    let code = |route: &str| route.split(is_js_space).collect::<String>().to_uppercase();
    let detail_base = board_url
        .rsplit_once('/')
        .map_or(board_url, |(base, _)| base);
    let queries: Vec<String> = route_stops
        .iter()
        .map(|(route, stop)| {
            format!(
                "route={}&id={}",
                utf8_percent_encode(&code(route), COMPONENT),
                utf8_percent_encode(stop, COMPONENT)
            )
        })
        .collect();
    let urls = queries.iter().map(|q| format!("{board_url}?{q}")).collect();
    let boards = fetch_all(urls, &fetch).await;
    let mut failed = 0;
    let mut listed: Vec<(String, Vec<String>)> = Vec::new();
    let mut details = Vec::new();
    for (((route, stop), query), page) in route_stops.iter().zip(&queries).zip(boards) {
        let Some(names) = page.and_then(|html| parse_board(&html, stop).ok()) else {
            failed += 1;
            continue;
        };
        for name in names {
            if let Some((_, routes)) = listed.iter_mut().find(|(known, _)| *known == name) {
                routes.push(route.clone());
            } else {
                details.push(format!(
                    "{detail_base}/servicebulletindetail.jsp?serviceBulletinName={}&{query}",
                    utf8_percent_encode(&name, COMPONENT)
                ));
                listed.push((name, vec![route.clone()]));
            }
        }
    }
    if route_stops.is_empty() || failed * 2 > route_stops.len() {
        return Err(invalid("Most BusTime route boards were unreadable"));
    }
    let mut bulletins = HashMap::new();
    for ((name, _), page) in listed.iter().zip(fetch_all(details, &fetch).await) {
        match page.and_then(|html| parse_bulletin(&html).ok()) {
            Some(bulletin) => {
                bulletins.insert(name.clone(), bulletin);
            }
            None => failed += 1,
        }
    }
    let route_ids = route_stops
        .iter()
        .map(|(route, _)| (code(route), route.clone()))
        .collect();
    Ok((records(&listed, &bulletins, &route_ids)?, failed > 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board(stop: &str, names: &[&str]) -> String {
        let links: String = names
            .iter()
            .map(|name| {
                format!(
                    r#"<a href="servicebulletindetail.jsp;jsessionid=AB12?serviceBulletinName={}&amp;id={stop}">x</a>"#,
                    name.replace(' ', "+")
                )
            })
            .collect();
        let heading = if names.is_empty() {
            ""
        } else {
            "Service Bulletins:<br/>"
        };
        format!("<li>Selected Stop #: {stop}</li>{heading}{links}")
    }

    fn bulletin(subject: &str, affected: &str) -> String {
        format!(
            "<hr/><table><tr><td><p><strong>Subject: </strong>{subject}</p></td></tr></table>\n<table><tr><td><strong>Affected Service:</strong></td><td>{affected}</td></tr></table>\n<table><tr><td>Use Lodi Street<br/>until further notice.</td></tr></table>\n<hr/>"
        )
    }

    async fn read(boards: [Option<String>; 3]) -> io::Result<(Value, bool)> {
        let routes =
            [("Sy 84", "1"), ("Sy 16", "2"), ("Sy 10", "3")].map(|(r, s)| (r.into(), s.into()));
        scrape_bustime_text_bulletins("https://sample.test/eta.jsp", &routes, move |url| {
            let page = if url.contains("serviceBulletinName=Holiday") {
                Some(bulletin("Holiday", "System-Wide"))
            } else if url.contains("serviceBulletinName=") {
                Some(bulletin("DETOUR Lodi", "Sy84 [Mattydale] "))
            } else {
                let at = ["SY84", "SY16", "SY10"]
                    .iter()
                    .position(|c| url.contains(c));
                at.and_then(|i| boards[i].clone())
            };
            async move { page }
        })
        .await
    }

    #[tokio::test]
    async fn scopes_each_bulletin_as_core_does() {
        let (rows, partial) = read([
            Some(board("1", &["Holiday", "DETOUR Lodi"])),
            Some(board("2", &["Holiday", "DETOUR Lodi"])),
            Some(board("3", &["Holiday"])),
        ])
        .await
        .unwrap();
        assert!(!partial);
        assert_eq!(rows[0]["sb"]["srvc"], json!([]));
        assert_eq!(rows[1]["sb"]["srvc"], json!([{"rt": "Sy 84"}]));
        assert_eq!(rows[1]["sb"]["efct"], "Detour");
        assert_eq!(
            rows[1]["sb"]["dtl"],
            "Use Lodi Street\nuntil further notice."
        );
    }

    #[tokio::test]
    async fn counts_unreadable_boards() {
        let (_, partial) = read([
            Some(board("1", &["Holiday"])),
            Some("<h1>Welcome</h1>".into()),
            Some(board("3", &[])),
        ])
        .await
        .unwrap();
        assert!(partial);
        assert!(read([Some(board("1", &[])), None, None]).await.is_err());
    }
}
