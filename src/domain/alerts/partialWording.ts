import { MONTH, WEEKDAY } from "./datedSentences";

/** What a reader puts where a known station or line was named. */
export const STATION = "qstation";
export const LINE = "qline";
export const AGENCY = "qagency";

/** Built on first use, and only for an agency that rates partial losses. */
export function compilePartialWording() {
  const hour = String.raw`\d{1,2}(?::\d\d)? ?(?:am|pm)`;
  // The end of a normal day. An earlier last train or closing hour leaves riders without service.
  const late = String.raw`(?:midnight|11(?::\d\d)? ?pm|12(?::\d\d)? ?am|[1-3](?::\d\d)? ?am)`;
  const opening = String.raw`(?:[4-9]|10)(?::\d\d)? ?am`;
  const about = String.raw`(?:at )?(?:(?:around|about|approximately) )?`;
  const stations = String.raw`(?:the )?${STATION}(?: airport)?(?: stations?)?(?:(?:, and |, | and | or |/)(?:the )?${STATION}(?: airport)?(?: stations?)?)*`;
  const lines = String.raw`(?:the )?${LINE}(?: (?:service|trains?|buses))?`;
  const service = String.raw`(?:bus|buses|trains?|trams|streetcars|ferry|ferries|boats|services?|routes|lines?|trips|operations|system|network|${LINE}|${AGENCY})`;
  const run = String.raw`(?:trains?|buses|ferries|trams|streetcars)`;
  const lasts = String.raw`(?:the )?(?:regular )?(?:last|final) (?:(?:${LINE}|[\p{L} ]{0,20}(?:-bound|bound)) )*${run}`;
  const day = String.raw`(?:${WEEKDAY}s?|${MONTH}|today|tonight|tomorrow|christmas|new year'?s?|thanksgiving|eve|day)`;
  const time = String.raw`(?:${day}|\d[\d:/]*(?:st|nd|rd|th)?(?: ?(?:am|pm))?|noon|midnight|morning|afternoon|evening|night|weekend|all day|until further notice)`;
  const when = String.raw`(?:(?:(?:on|from|to|at|until|through|between|after|before|starting|beginning|this|and) |, ?|-)*${time})`;
  const cause = String.raw`(?:,? (?:due to|because of) (?:an? |the )?(?:police activity|medical emergency|equipment problem|signal problem|power outage|track ?work|track maintenance|maintenance|construction|weather|flooding|fire))`;
  const state = String.raw`(?:is|are|will be|has been|have been|remains?)(?: (?:now|currently|temporarily))?`;
  const lost = String.raw`(?:suspended|cancell?ed|not (?:running|operating|in service))`;
  /** One plain sentence and nothing joined to it, so it can hide no wider loss. */
  const whole = (loss: string) =>
    new RegExp(`^(?:${when},? )?(?:${loss})(?:${cause}| ${when}|, ${when})*$`, "u");
  return {
    /** Stations, lines or a stretch that lose everything, which riders there must be told. */
    closedStations: whole(
      [
        String.raw`${stations} (?:${state} (?:closed|bypassed|skipped|not (?:being )?served|out of service)|will not be served|closed)`,
        String.raw`${run} (?:are|will be) (?:bypassing|skipping|not stopping at) ${stations}`,
        String.raw`${run} (?:will )?(?:bypass|skip|not stop at) ${stations}`,
        String.raw`(?:there (?:is|will be) )?no (?:train |rail |bus )?service (?:at|to|from|to or from) ${stations}`,
      ].join("|"),
    ),
    closedStretch: whole(
      [
        String.raw`(?:there (?:is|will be) )?no (?:train |rail |bus )?service between ${STATION}(?: station)? and ${STATION}(?: stations?)?`,
        String.raw`(?:(?:train|rail|bus) )?service between ${STATION}(?: station)? and ${STATION}(?: stations?)? ${state} (?:suspended|not running|not operating)`,
      ].join("|"),
    ),
    closedLines: whole(
      [
        String.raw`${lines} (?:${state} ${lost}|will not (?:run|operate))`,
        String.raw`(?:there (?:is|will be) )?no ${LINE} (?:service|trains?|buses)`,
      ].join("|"),
    ),
    /** Introduces hours added after the regular day. What they leave out loses nothing. */
    addedHours: new RegExp(
      String.raw`^(?:our|the) (?:${late} )?(?:extended|extra|additional|late-night) (?:late-night )?service will be as follows:?$`,
      "u",
    ),
    addedHeading: new RegExp(
      String.raw`^(?:new year's eve )?(?:${late} )?(?:extended|late-night) service(?: - more info(?:rmation)?)?$`,
      "u",
    ),
    /** Read only of added hours. */
    withinAddedHours: new RegExp(
      [
        String.raw`^${stations} will not be served$`,
        String.raw`\b${lines} will be the only line running in\b`,
        String.raw`\b${lines} will run from ${STATION} to ${STATION} only$`,
        String.raw`^there is no additional (?:${STATION}-bound )?service between ${stations}$`,
        String.raw`\bthe last ${LINE} train will be in service from\b`,
      ].join("|"),
      "gu",
    ),
    /** Hours a service runs, and whether they are a normal day's. */
    hours: new RegExp(
      String.raw`(?:${hour}|noon|midnight) ?(?:-|to|until|through) ?(?:${hour}|noon|midnight)`,
      "gu",
    ),
    fullDay: new RegExp(String.raw`^${opening} ?(?:-|to|until|through) ?${late}$`, "u"),
    lateStart: new RegExp(
      String.raw`\b(?:start(?:s|ing)?|begin(?:s|ning)?|open(?:s|ing)?) (?:at |from )?(?!${opening})(?:${hour}|noon|midnight)`,
      "u",
    ),
    /** A schedule for part of the network, which leaves the rest unsaid. */
    stretch: new RegExp(String.raw`\b(?:between|from) (?:the )?${STATION}\b`, "u"),
    /** Late or slow service, whose hours are when it is worse rather than when it runs. */
    slowed: /\b(?:delay(?:s|ed)?|single[- ]track(?:ing|ed)?)\b/u,
    /** Part of the day, or some trains, at a stated limit. */
    limited: new RegExp(
      [
        String.raw`\b${lasts}(?: of the (?:evening|night|day))?(?: \(${LINE}\))? will be dispatched from the end of their lines at ${late}(?= |$)`,
        String.raw`\b${lasts} (?:running |heading )?(?:toward |towards |through |to )[^.,;]{1,40}? will (?:be|run|leave|depart)(?: through [^.,;]{1,40}?)? ${about}${late}$`,
        String.raw`\bextended (?:late-night )?service until ${late}(?= |$)`,
        String.raw`\b(?:the )?(?:last|final) (?:${LINE} )?${run} to ${STATION}(?: station)? (?:will )?(?:proceed|continue) to ${STATION}\b`,
        String.raw`\bthe (?:last|final) train of the (?:evening|night|day) (?:bypasses|skips) ${STATION}(?:, as it always does)?(?:, and goes straight to ${STATION})?`,
        String.raw`\bshuttle train (?:service plan\b|running every (?:\d|[12]\d|30) minutes between ${STATION} and ${STATION}\b)`,
      ].join("|"),
      "gu",
    ),
    /** States train lengths or a normal day's hours, so its dates bound nothing. */
    running: new RegExp(
      [
        String.raw`\bbegan to run some longer trains\b[^.]{0,80} with some shorter trains running\b`,
        String.raw`\(${opening} opening\)`,
        String.raw`\brunning special service on\b`,
      ].join("|"),
      "u",
    ),
    /** Says when or where service runs, so outside it there may be none. */
    bounded: new RegExp(
      [
        String.raw`\b(?:${hour}|noon|midnight)(?= |$|[,;)-])`,
        String.raw`\b(?:${WEEKDAY}s?|${MONTH}|christmas|new year'?s?|thanksgiving|today|tonight|tomorrow|weekdays?|weekends?|holidays?)\b`,
        String.raw`\bbetween (?:the )?${STATION}\b|\bfrom (?:the )?${STATION}(?: station)? to\b`,
        String.raw`\bevery (?:\w+ )?hours?\b|\bhourly\b|\bonce\b|\btwice\b|\bweekly\b(?! basis)|\b\d+ hours?\b`,
      ].join("|"),
      "u",
    ),
    /** Ordinary words that may still say a station, a day or the whole service is lost. */
    doubtful: new RegExp(
      [
        String.raw`\b(?:${service}|we|it) (?:is|are|has been|have been|(?:will|may|can) (?:now |also )?be)\b(?! (?:(?:now|also|currently|both|better|more|evenly|often|slightly) )*(?:spaced|improved|updated|at the platform|running|\d+-cars?|expected|providing|located|able|coordinated|timed|delayed|changing)\b)`,
        String.raw`\b(?:take|use|using|ride|riding|drive|driving|via|on)\b[^,;]*\b(?:bus|buses|ferry|ferries)\b|\bshould drive\b`,
        String.raw`\b(?:take|taking|in) place of\b|\b(?:trains?|buses|service) (?:will )?take\b`,
        String.raw`\bone (?:train|bus|trip|line|route)\b`,
        String.raw`(?<!\bhow trains )\b(?:go|goes|going|continue|continues|continuing|travel|travels|traveling|run|runs|running) (?:straight |on )?through\b(?= ${STATION}|$)`,
      ].join("|"),
      "u",
    ),
    runs: /\b(?:bus(?:es)?|trains?|trams?|streetcars?|ferr(?:y|ies)|boats?|shuttles?|services?|routes?|trips?|qline|operations?|run(?:s|ning)?|operat(?:e|es|ing))\b/u,
    /** Harmless in any notice, though a word in it is not on its own. */
    exempt: new RegExp(
      [
        // Paying, parking and calling for help.
        String.raw`\bno (?:setup|registration|reservation) is (?:required|needed)\b`,
        String.raw`\bno (?:(?:special|holiday|event|extra|additional|or) )*fares\b`,
        String.raw`\bwill only be charged full fare\b`,
        String.raw`\btap out\b`,
        String.raw`\b(?:text|call|contact|contacting|report (?:(?:criminal|suspicious|or|activity|directly) )+to) (?:\w+ )?police\b(?: dispatch\b)?`,
        String.raw`\bin an emergency\b`,
        String.raw`\bemergency call button\b`,
        String.raw`\beach end of the train car\b`,
        String.raw`^stay safe$`,
        String.raw`\bbegan to run some longer trains\b|^longer trains added ${MONTH} \d+[a-z ]*$`,
        String.raw`\(${opening} opening\)`,
        // Trains and platforms.
        String.raw`\b(?:in|coming) and out of(?= )`,
        String.raw`\brolling out (?:new |improved )?schedules\b`,
        String.raw`\bimprovements being rolled out\b`,
        String.raw`\b(?:meaning it will be an )?(?:exit|boarding) only platform\b`,
        String.raw`\bwill now only occur on platforms? \d(?: and \d)?(?= |$)`,
        String.raw`\bfor riders getting off at\b`,
        String.raw`\band then those trains will head out of service to the (?:nearby )?yard$`,
        String.raw`\bwithout being delayed by ${LINE} trains being tak(?:en|ing) out of service to the yard$`,
        String.raw`\bhold (?:for an? ${LINE} train)\b|\bholds longer due to a change in train operators\b`,
        String.raw`\bwill leave first\b`,
        String.raw`\brun closer together\b|\bpull up together\b|\bleading to platform and train crowding\b`,
        String.raw`\bwill carry over to the ${MONTH} \d+ schedule change\b`,
        String.raw`\bfrom [\d and]+ minutes today to [\d and]+ minutes\b|\band thus improving\b`,
        String.raw`\bservice will be improved throughout the system\b|\bthroughout the holiday season\b`,
        String.raw`\b(?:will be )?spaced \d+ minutes apart instead of [\d and]+ minutes(?: today)?\b`,
        String.raw`\bwill be no more than \d+ minutes\b`,
        String.raw`\bwait(?:ing)? times?\b|\briders are waiting \d+ minutes\b`,
        String.raw`\bless (?:\w+ )?(?:crowding|congestion)\b`,
        String.raw`\briders coming back from\b`,
        String.raw`\bthe rest (?:will remain|were)\b`,
        String.raw`\(previously (?:[\d ,-]|\b(?:cars?|and|the|rest|were|ran|trains|as|one|two|three|four|five|six)\b)+(?:\)|$)`,
        String.raw`\bwill not need to transfer\b`,
        String.raw`\bis expected to last through \d{4}\b`,
        String.raw`\bclear path\b|\bchoke point\b`,
        String.raw`\btimes will shift by a few minutes\b`,
        String.raw`\briders who have boarded\b|\bbrief dwell time\b|\breverse trip\b`,
        String.raw`\b(?:on the first operator|first announced|to be the first area|arrives first)\b`,
        String.raw`\b(?:when you )?input trips on and after ${MONTH} \d+\b`,
        String.raw`\bif their trip is impacted\b|\bservice impacts in this area\b`,
        String.raw`\bcurrent limitation of \d+\b`,
        String.raw`\breplac(?:e|ing) (?:[\w']+ ){0,3}control system with\b`,
      ].join("|"),
      "gu",
    ),
    /** Fares, parking and safety advice, whose "only" or "not" is about riders' cards and cars. */
    aside:
      /\b(?:fares?|parking|park in|parked|cards?|discounts?|tap|police|phone|license plate|emergency call|paying)\b/u,
    asideLimits: /\b(?:no|not|only|without|unless|except|park)\b|\p{L}n't\b/gu,
    /** Points at the sentence before it, so it is read only after advice. */
    followsAside: new RegExp(
      [
        String.raw`^this applies to all (?:\w+ )?stations except for ${stations}(?:, which are operated by [a-z]+)?$`,
        String.raw`^this is not to be used while travell?ing for several days in a row$`,
      ].join("|"),
      "u",
    ),
    /** A direction by where it goes, such as "San Francisco-bound". */
    directions:
      /\b(?!(?:All|Every|Each|No|Only|Last|Final|Other|Any)\b)(?:\p{Lu}\p{L}+ )?\p{Lu}\p{L}+-bound\b/gu,
    everyone: /\b(?:everything|everyone|everybody|anything)\b/u,
    /** Reaches past whatever is named, so nothing in the notice may be narrowed. */
    wide: /\b(?:system|network|service)[ -]?wide\b|\b(?:all|every|entire|whole|each|other|others|remaining|any)\b(?: [\p{L}\d'-]+){0,3} (?:lines?|routes?|stations?|trains?|buses|services?|system|network|stops?|trips?)\b|\b(?:throughout|everywhere|elsewhere|nearby|surrounding|downtown|various|(?:city|region)[ -]?wide)\b|\b(?:routes?|lines?|rt) #?\d|\band (?:the )?(?:buses|trains|ferries|trams|service)\b(?! impacts in this area)/u,
    linking: /^(?:downtown|toward|heading|beyond|across|with|as|commuting)$/u,
    /** More words that are harmless in any notice. One that could state a loss needs a phrase above. */
    known: new Set(
      (
        `${STATION} ${LINE} ` +
        // Paying, parking and safety.
        "pay paying payment accepts accepted contactless debit credit methods such adult apply uses within window calculated automatically accounts upgraded generation click offers inexpensive multi many online reservations official website overview plane find read comprehensive guide rates season required reserved reservation charged agency agencies discount discounts full via purchase option options drive quick experience higher demand reach emergency call button car cars located side doors above inside note number numbers text app mobile store google play allows quickly discreetly report criminal suspicious activity directly offer safety staff staffing person needs card cards device devices phone " +
        // Service and schedules.
        "event extra additional providing provide trains bound airport international grand meet point follows peninsula bay downtown further cross platforms connection connections connecting connect " +
        "another coming come heading beyond toward across transbay going same then one non direct entire several how current timing eight six seven five transferring improve improves improving improvement improvements enhance reliability performance efficiency efficiencies efficient better best easy ease easier faster sooner shorter longer even evenly headways spaced spacing apart between crowding congestion volatility frequency length peak commute commuting period periods busiest increase increased capacity projected together " +
        "configuration center single terminal switches ripple effects effect causing single movement operations planning department development realized creative cost neutral resilient become simplifying like unlock benefits meaning means ensure example " +
        "accommodates continued continuing late modern modernized modernize aged state-of-the-art state art based cbtc transform enable enabling core section track trackside phase reached prioritized bring already always " +
        "coordination coordinated coordinating regional region sync syncing whole way aligned aligning alignment advancing key priority general managers weekly basis make makes making focused enough opportunities look share met since announced twice once summer winter spring fall mid big " +
        "review reviewing planner planning encourage posted below pdfs updated update input inputs explainer watch indicate taking place see check more here " +
        "compounding slightly often currently confusion thinking frustrating pattern while following distribute gives give save reducing reduce targeted however straight proceed loops plus use used because due must"
      ).split(" "),
    ),
  };
}
