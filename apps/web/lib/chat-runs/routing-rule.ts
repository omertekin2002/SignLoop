import type { TaskBudgetMinutes } from "./budget";

const HOUR_BUDGET =
  /\b(?:60[\s-]*min(?:ute)?s?|(?:an?|one|1|full|whole|entire|about an?|around an?|roughly an?|up to an?)[\s-]*hour|one-hour|1-hour|hour[- ]long)\b/;

const QUICK_OR_DECLINED =
  /\b(?:quick (?:answer|reply|response|summary)|(?:reply|answer|respond) (?:directly |right )?(?:here|now|in chat)|keep (?:this|it) (?:here|in chat|as a quick reply)|no background|not in the background|without (?:a |any )?background|(?:instead of|rather than) (?:running |starting |using )?(?:a |an )?background|(?:do not|don't|dont|never|skip) .{0,45}\b(?:background|long[- ]running|saved task|background task))\b/;

const OWN_CONTRACT =
  /\b(?:(?:my|this|our|the|attached|uploaded) (?:contract|agreement|lease|nda|msa|sla|sow)|signloop (?:contract|project))\b/;

const IMAGE_REQUEST =
  /\b(?:(?:generate|create|make|render|sketch|paint|draw) (?:me )?(?:an? )?(?:image|picture|photo|illustration|drawing|icon|logo|poster|artwork|graphic)|draw me)\b/;

const DEFINITION_PREFIX =
  /^(?:what (?:is|are|'s)|define|explain|describe|how (?:does|do)|why (?:does|do)|tell me (?:about|what|how|the difference)|give me (?:a |an )?(?:definition|overview|explanation) of)\b/;

const EXPLICIT_BACKGROUND =
  /\b(?:(?:work|run|do|research|compare|complete|prepare|make|write|create|build|check|investigate|finish|process|analy[sz]e|compile|verify|audit|gather|collect|generate|export|produce|draft|handle|tackle|take care of)\b.{0,120}\b(?:in the background|asynchronously|unattended)\b|\b(?:run|start|launch|queue|do|handle|execute|treat (?:this|it) as|kick off|set up|make (?:this|it)) (?:this |it )?(?:as )?(?:a |an )?background (?:task|job|run|mode|work|process)\b|\b(?:keep|continue|stay) working\b|\bwhile i(?:'m| am) (?:away|out|offline|in a meeting|busy|gone|asleep|stepped away|at lunch|grabbing|driving)\b|\b(?:after i|once i) (?:close|leave|log off|sign out|step away|disconnect|shut down)\b.{0,30}\b(?:chat|tab|window|browser|laptop|app|session)?\b|\bi(?:'ll| will) (?:check back|come back|return|be back) (?:later|soon|in (?:a bit|an hour|\d+\s*min))|\bdon't wait for me\b|\bleave (?:this|it) running\b|\bno rush[,;. ]+(?:work|finish|run|take|keep|do)\b|\b(?:spend|take|use|allocate|give yourself) (?:up to )?(?:(?:15|20|30|45|60|several)[\s-]*min(?:ute)?s?|(?:about |around |roughly )?(?:an?|one|1|full)[\s-]*hour)\b)/;

const TIMED_WORK =
  /\b(?:work|run|research|compare|analy[sz]e|check|monitor|compile|build|prepare|write|verify|test|process|audit|investigate|poll|watch|crawl|scrape|simulate)\b.{0,80}\bfor (?:the next |up to |about |around |a full |a )?(?:(?:15|20|30|45|60)[\s-]*min(?:ute)?s?|(?:an?|one|1)[\s-]*hour)\b/;

const OUTPUT_VERB =
  /\b(?:make|write|prepare|deliver|give me|create|produce|export|generate|build|save|provide|return|draft|put|compile|output|package|assemble|format|convert|turn|render|hand me|send me)\b/;

const INPUT_FORMAT_PHRASE =
  /\b(?:(?:from|of|using|based on|out of|inside|attached|uploaded|existing|read(?:ing)?(?: the)?|open(?:ing)?(?: the)?|parse(?:ing)?(?: the)?)\s+(?:the\s+|this\s+|my\s+|our\s+|an?\s+)?|(?:in)\s+(?:the\s+|this\s+|my\s+|our\s+))(?:(?:attached|uploaded|existing|source|input|current)\s+)?(?:pdf|docx|word\s+doc(?:ument)?|txt|plain\s+text|markdown|md|csv|xlsx|excel|spreadsheet|workbook|table|json|html|pptx|slides?|file|document)s?\b/g;

const FORMAT_GROUPS: readonly [string, RegExp][] = [
  ["pdf", /\bpdfs?\b/],
  ["docx", /\b(?:docxs?|word\s+doc(?:ument)?s?)\b/],
  ["txt", /\b(?:txts?|plain[\s-]text(?:\s+file)?|text\s+file)\b/],
  ["md", /\b(?:md|markdown)\b/],
  ["csv", /\bcsvs?\b/],
  ["sheet", /\b(?:xlsx|excel(?:\s+(?:file|sheet|workbook))?|spreadsheets?|workbooks?)\b/],
  ["json", /\bjson(?:\s+file)?\b/],
  ["html", /\bhtml(?:\s+(?:file|page|report))?\b/],
  ["slides", /\b(?:pptx|powerpoint|slide\s+decks?|presentations?)\b/],
  ["table", /\btables?\b/],
];

const MULTI_FILE_EXPLICIT =
  /\b(?:(?:two|2|three|3|four|4|five|5|six|6|several|multiple|separate|a pair of|a couple of|a set of|both) (?:separate |distinct |different |downloadable |individual )?(?:downloads?|files?|documents?|pdfs?|docxs?|csvs?|txts?|spreadsheets?|workbooks?|reports?|briefs?|memos?|summaries|guides?|exports?|deliverables?|attachments?|handouts?|packets?|decks?)|(?:separate|individual|its own|their own) (?:file|document|pdf|docx|csv|txt|markdown|report|brief|summary|sheet|spreadsheet|workbook|export) for each|(?:one|first) (?:as |in )?(?:a |an )?(?:pdf|docx|txt|md|markdown|csv|xlsx|spreadsheet|workbook|json|html|table) .{0,50}\b(?:and (?:one|another|a second|the other)|second) (?:as |in )?(?:a |an )?(?:pdf|docx|txt|md|markdown|csv|xlsx|spreadsheet|workbook|json|html|table))\b/;

const RESEARCH_VERB =
  /\b(?:research|compare|investigate|verify|check|read|find|review|analy[sz]e|audit|benchmark|survey|evaluate|compile|gather|collect|profile|map|catalog(?:ue)?|cross-check|fact-check|look up|pull|scrape|crawl|scan|track|monitor|rank|score|assess|inspect|study|explore|summari[sz]e)\b/;

const RESEARCH_COUNT =
  /\b(?:[6-9]|[1-9]\d{1,3}|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred|dozens?|tens?) (?:different |distinct |separate |public |online |major |top |leading |competing |rival |external |open )?(?:[\p{L}\p{N}-]+ ){0,3}(?:vendors?|products?|sites?|websites?|webpages?|pages?|sources?|companies|firms?|competitors?|tools?|services?|platforms?|providers?|plans?|apps?|applications?|frameworks?|libraries|articles?|papers?|studies|reports?|publications?|blogs?|organi[sz]ations?|agencies|suppliers?|brands?|models?|brokers?|banks?|insurers?|universities|stores?|listings?|repos?|repositories|packages?|apis?|endpoints?|docs|links?|urls?|references?|citations?|cases?|filings?|patents?|datasets?|records?|entries|candidates?|alternatives?|solutions?|options?)\b/u;

const DEEP_RESEARCH =
  /\b(?:deep|in-depth|comprehensive|exhaustive|thorough|extensive|systematic|full-scale|wide-ranging|multi-source|end-to-end) (?:web |market |competitive |vendor |product |pricing |literature |regulatory |policy |technical |industry )?(?:research|investigation|audit|benchmark(?:ing)?|survey|analysis|landscape|comparison|due diligence|review|scan|study)\b/;

const LONG_RUNNING =
  /\b(?:long[- ]running|outlive (?:a |this )?request|(?:may|might|will|could) take (?:a long time|several minutes|many minutes|a while|more than a few minutes)|multi[- ]?(?:step|stage|phase|round|pass) (?:research|investigation|audit|analysis|verification|workflow|pipeline|comparison|benchmark|build|test))\b/;

const HEAVY_BATCH =
  /\b(?:crawl|scrape|spider|audit|verify|cross-check|fact-check|reconcile|process|parse|clean|transform|benchmark|stress[- ]?test|backtest|simulate|check|scan|inspect|review|analy[sz]e|compile|extract|index|catalog(?:ue)?|run|test|evaluate)\b.{0,90}\b(?:every single|all (?:of )?(?:the )?(?:pages?|urls?|links?|endpoints?|files?|records?|rows?|entries|products?|vendors?|sites?|websites?|docs|articles?|papers?|reports?|invoices?|transactions?|logs?|issues?|commits?|items?)|(?:dozens|hundreds|thousands|millions|\d{2,3}(?:,\d{3})*) (?:of )?(?:pages?|urls?|links?|files?|records?|rows?|entries|iterations?|simulations?|runs?|samples?|trials?|cases?|items?|products?|vendors?|sites?|endpoints?|documents?|articles?|papers?|invoices?|transactions?|logs?)|the entire (?:site|website|catalog(?:ue)?|dataset|archive|codebase|directory|docs|documentation|repository))\b/;

const HEAVY_COMPUTE_VERB =
  /\b(?:run|execute|perform|write and run|build and run|do|compute|simulate|conduct|launch|start)\b/;
const HEAVY_COMPUTE_WORK =
  /\b(?:monte carlo|brute[- ]?force|grid search|hyperparameter|exhaustive search|full regression|stress test|load test|backtest|numerical simulation|parameter sweep|batch job|long calculation|heavy computation|full test suite|benchmark suite)\b/;

const MONITOR_OR_WAIT =
  /\b(?:keep checking|poll .{0,40}(?:until|every|for)|monitor .{0,50}(?:for|over|until)|watch .{0,40}until|wait (?:for .{0,40})?to (?:finish|complete|settle|deploy|build)|check back (?:every|periodically|until))\b/;

const SYNTHESIS_LANDSCAPE =
  /\b(?:compile|build|create|produce|assemble|prepare|put together) (?:a |an )?(?:complete|comprehensive|exhaustive|full|detailed|thorough) (?:market |competitive |vendor |industry |pricing |feature )?(?:landscape|directory|catalog(?:ue)?|database|matrix|dossier|benchmark|audit|report)\b.{0,80}\b(?:across|covering|of|comparing|from|with)\b/;

const ENUM_TRIGGER =
  /\b(?:compare|research|benchmark|evaluate|audit|check|analy[sz]e|review|verify|survey|profile)\s+([^.!?\n]{15,320})/;

function countOutputFormats(text: string): number {
  const cleaned = text.replace(INPUT_FORMAT_PHRASE, " ");
  const found = new Set<string>();
  for (const [key, pattern] of FORMAT_GROUPS) {
    if (pattern.test(cleaned)) found.add(key);
  }
  // A "table" alone is only a second format alongside a concrete file format.
  if (found.has("table") && found.size === 1) return 0;
  return found.size;
}

function hasSixEnumeratedTargets(text: string): boolean {
  const match = ENUM_TRIGGER.exec(text);
  if (!match) return false;
  const tail = match[1]!.split(/\b(?:for|across|on|by|in terms of|and (?:tell|give|write|create|export|recommend|summarize|rank))\b/)[0]!;
  const parts = tail
    .split(/,\s*(?:and\s+)?|\s+and\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.split(/\s+/).length <= 4);
  return parts.length >= 6;
}

/** A local hint for general-purpose saved chat. Never infer permission from
 * earlier messages, file contents, model output or a tool result. */
export function suggestedBudget(message: string): TaskBudgetMinutes | null {
  const text = message
    .slice(0, 4000)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;

  if (
    QUICK_OR_DECLINED.test(text) ||
    OWN_CONTRACT.test(text) ||
    IMAGE_REQUEST.test(text)
  )
    return null;

  const budget: TaskBudgetMinutes = HOUR_BUDGET.test(text) ? 60 : 30;

  if (EXPLICIT_BACKGROUND.test(text) || TIMED_WORK.test(text)) {
    return budget;
  }

  const writing = OUTPUT_VERB.test(text);
  const multiOutput =
    writing &&
    (countOutputFormats(text) >= 2 || MULTI_FILE_EXPLICIT.test(text));
  if (multiOutput) return budget;

  const urlCount = text.match(/https?:\/\//g)?.length ?? 0;

  // Pure conceptual/definition questions stay short unless they explicitly request
  // background execution, multiple outputs, or 6+ URLs.
  if (DEFINITION_PREFIX.test(text) && urlCount < 6) {
    return null;
  }

  const research = RESEARCH_VERB.test(text);
  if (
    research &&
    (urlCount >= 6 ||
      RESEARCH_COUNT.test(text) ||
      DEEP_RESEARCH.test(text) ||
      hasSixEnumeratedTargets(text))
  ) {
    return budget;
  }

  if (
    LONG_RUNNING.test(text) ||
    HEAVY_BATCH.test(text) ||
    (HEAVY_COMPUTE_VERB.test(text) && HEAVY_COMPUTE_WORK.test(text)) ||
    MONITOR_OR_WAIT.test(text) ||
    SYNTHESIS_LANDSCAPE.test(text)
  ) {
    return budget;
  }

  return null;
}
