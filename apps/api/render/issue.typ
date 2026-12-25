// NEWS-RENDER R0: the issue template (skeleton), Typst 0.15.1.
// Its only input is /issue.json, written by src/render/prepare.ts. Every string an officer typed
// reaches the page as a Typst str, placed as text: never markup, never evaluated, never a path.
// An image path is built here from an id that is a uuid AND on the data's list of images given;
// nothing else names a file. The look comes from d.theme (src/render/theme.ts, D1).
// No function here loads anything but that one data file (template.test.ts, item 2).
#let d = json("/issue.json")
#let th = d.theme
#let col = th.colours
#let aud = d.audience
#let ed = d.edition
#let pts(n) = n * 1pt
#let months = ("January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December")
#let placeholder = text(style: "italic")[Members-only passage, in the members' copy.]
// S5: where a part is withheld from every copy (a redacted node), what the web reader says, in both audiences.
#let not-shown-inline = text(style: "italic")[(not shown)]
#let not-shown-block = text(style: "italic")[Part of this text is not shown.]

#let FILE-ID = regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
#let drawable(id) = type(id) == str and id.match(FILE-ID) != none and id in d.images

// Item 11 (A5): a word over n characters (24; 8 in a calendar cell, about an inch wide) is set as
// unbreakable boxes of n clusters, so a line may break between boxes: no character is added or lost.
#let brk(s, n: 24) = s.split(" ").map(w => {
  let c = w.clusters()
  if c.len() <= n { w } else { c.chunks(n).map(x => box(x.join())).join() }
}).join(" ")
#let lines(s, n: 24) = s.split("\n").map(x => brk(x, n: n)).join(linebreak())
// S3: the one place a link is made, and only to https: or mailto:.
#let safe-link(url, body) = if type(url) == str and (url.starts-with("https://") or url.starts-with("mailto:")) { link(url, text(fill: rgb(col.link), underline(body))) } else { body }

// A12 (R5a): a proof before the volume and issue are set says so; a final always has both (the freeze needs them).
#let volno = if ed.volume == none or ed.issueNumber == none { "Volume and issue not set yet" } else { "Volume " + str(ed.volume) + ", Issue " + str(ed.issueNumber) }

#set document(title: ed.masthead + ", " + ed.title + ", " + volno, author: "Northwest Florida Mensa")
#set text(font: th.bodyFonts, lang: "en", region: "us", size: pts(th.bodySize), fill: rgb(col.text), hyphenate: false)
#set par(justify: false, leading: 0.6em, spacing: 0.9em)
#show heading: set text(font: th.headingFonts, weight: "semibold")
#show heading.where(level: 1): set text(size: pts(th.titleSize))
#show heading.where(level: 2): set text(size: pts(th.boxTitleSize))

#let inl(n) = {
  if n.type == "text" {
    text(weight: if n.at("bold", default: false) { "bold" } else { "regular" }, style: if n.at("italic", default: false) { "italic" } else { "normal" }, lines(n.text))
  } else if n.type == "link" {
    safe-link(n.href, n.children.map(inl).join())
  } else if n.type == "members" {
    if aud == "members" { n.children.map(inl).join() } else { placeholder }
  } else { not-shown-inline }
}
#let inls(xs) = xs.map(inl).join()

// R1: a minutes piece is an outline, numbered I., A., 1., a. by list depth, each level indented; any
// other numbered list counts 1., a., i.
#let numbered(depth, outline) = if outline { ("I.", "A.", "1.", "a.").at(calc.min(depth, 3)) } else { ("1.", "a.", "i.").at(calc.rem(depth, 3)) }
#let blk(b, depth: 0, outline: false) = {
  if b.type == "paragraph" { par(inls(b.children)) }
  else if b.type == "heading" { align(center, par(strong(inls(b.children)))) }
  else if b.type == "list" {
    let items = b.items.map(it => it.map(x => blk(x, depth: depth + 1, outline: outline)).join())
    if b.ordered { enum(numbering: numbered(depth, outline), ..items) } else { list(..items) }
  }
  else if b.type == "quote" { quote(block: true, b.children.map(x => blk(x, depth: depth, outline: outline)).join()) }
  else if b.type == "image" { if drawable(b.fileId) { figure(image("/img/" + b.fileId + ".png", alt: b.alt, width: 3in)) } }
  else if b.type == "members" {
    if aud == "members" { b.children.map(x => blk(x, depth: depth, outline: outline)).join() } else { par(placeholder) }
  }
  else { par(not-shown-block) }
}
#let tree(t, outline: false) = t.blocks.map(b => blk(b, outline: outline)).join()

// A bordered box; with a title, an H2 in a shaded bar that repeats on later pages as "<title>, continued".
#let boxc = counter("box")
#let boxed(title: none, body) = {
  boxc.step()
  context {
    let n = boxc.get().first()
    [#metadata(n)<boxstart>]
    let head = if title != none {
      (grid.header(grid.cell(fill: rgb(col.boxTitleFill), align: center, inset: 6pt, context {
        let starts = query(<boxstart>).filter(m => m.value == n)
        if starts.len() > 0 and starts.first().location().page() < here().page() { text(font: th.headingFonts, size: pts(th.boxTitleSize), weight: "semibold", brk(title) + ", continued") }
        else { heading(level: 2, brk(title)) }
      })),)
    } else { () }
    block(above: 10pt, below: 10pt, grid(columns: (100%,), stroke: 1pt, ..head, grid.cell(inset: 8pt, body)))
  }
}

#set page(paper: "us-letter", margin: (x: 0.75in, top: 1in, bottom: 1in),
  header: context { if here().page() > 1 { align(center, text(size: pts(th.floorSize), ed.masthead + ", " + ed.title + ", " + volno)) } },
  footer: context { align(center, text(size: pts(th.floorSize), str(here().page()))) })

// ---------- R3a LAYOUT-RENDER: places ----------
// Every piece, standing box and table carries its place: a section, a position in it, and (a piece or a box) a
// size. A section prints its entries by position (the input's order breaks a tie). small: half the width;
// large: a new page first; normal: the whole width. The tables print in the members copy only (D5).
// A whole number of 0 or more with its thousands grouped: 1,234.
#let grouped(n) = {
  let whole = str(n)
  let groups = ()
  while whole.len() > 3 { groups.insert(0, whole.slice(whole.len() - 3)); whole = whole.slice(0, whole.len() - 3) }
  groups.insert(0, whole)
  groups.join(",")
}
// Cents as dollars, grouped; below zero in parentheses, as accounts print it: (999.93).
#let money(c) = {
  let a = calc.abs(c)
  let s = grouped(calc.quo(a, 100)) + "." + str(calc.rem(a, 100) + 100).slice(1)
  if c < 0 { "(" + s + ")" } else { s }
}
// A figures table is a few rows: it never splits over two pages (its period, which can be long, may).
#let treasurer-box(t) = boxed(title: "Treasurer's Report", {
  par(lines(t.period))
  block(breakable: false, table(columns: (2.5in, 1.5in), align: (left, right), stroke: 0.5pt,
    table.header([*Item*], [*Amount*]),
    [Beginning balance], money(t.beginningCents),
    [Deposits], money(t.depositsCents),
    [Checks and deductions], money(t.checksCents),
    [Ending balance], money(t.endingCents)))
})
#let membership-box(m) = boxed(title: "Membership Report", {
  par(lines(m.period))
  block(breakable: false, table(columns: (2.5in, 1.5in), align: (left, right), stroke: 0.5pt,
    table.header([*Item*], [*Count*]),
    [New members], grouped(m.entered),
    [Members who left], grouped(m.exited),
    [Total members], grouped(m.total)))
})
#let entries(section) = {
  let xs = d.standing.filter(s => s.section == section).map(s => (kind: "standing", position: s.position, size: s.size, v: s))
  xs += d.pieces.filter(p => p.section == section).map(p => (kind: "piece", position: p.position, size: p.size, v: p))
  if aud == "members" and d.treasurer != none and d.treasurer.section == section { xs.push((kind: "treasurer", position: d.treasurer.position, size: "normal", v: d.treasurer)) }
  if aud == "members" and d.at("membership", default: none) != none and d.membership.section == section { xs.push((kind: "membership", position: d.membership.position, size: "normal", v: d.membership)) }
  xs.sorted(key: x => x.position)
}
#let entry-body(x) = {
  if x.kind == "standing" { boxed(tree(x.v.tree)) }
  else if x.kind == "piece" { boxed(title: x.v.title, tree(x.v.tree, outline: x.v.at("outline", default: false) == true)) }
  else if x.kind == "treasurer" { treasurer-box(x.v) }
  else { membership-box(x.v) }
}
#let entry(x) = {
  if x.size == "large" { pagebreak(weak: true) }
  if x.size == "small" { block(width: 50%, entry-body(x)) } else { entry-body(x) }
}
// A section's entries; each on its own page when `each-page`.
#let section-entries(section, each-page: false) = for x in entries(section) {
  if each-page { pagebreak(weak: true) }
  entry(x)
}

// ---------- cover ----------
#if drawable(ed.mastheadImage) { align(center, image("/img/" + ed.mastheadImage + ".png", width: 5in, alt: ed.masthead)) }
#align(center, heading(level: 1, brk(ed.masthead + ", " + ed.title)))
#align(center, text(size: pts(th.bodySize), volno))
#section-entries("cover")
#if d.ballot != none { align(center, text(size: pts(th.boxTitleSize), weight: "bold", fill: rgb(col.banner), "This issue holds the election ballot.")) }

// ---------- officers, then the front, columns, articles, flyers and notes ----------
#pagebreak()
#boxed(title: "Executive Committee", d.offices.map(o => brk(o.title) + ": " + if o.holders.len() == 0 { "Vacant" } else { o.holders.map(brk).join(" and ") }).join(linebreak()))
#section-entries("front")
#{
  set par(justify: true)
  section-entries("column")
  section-entries("article")
}
#section-entries("flyer")
#section-entries("notes")

// ---------- event summary ----------
#let short-date(iso) = months.at(int(iso.slice(5, 7)) - 1).slice(0, 3) + " " + str(int(iso.slice(8, 10)))
#if d.events.len() > 0 {
  pagebreak()
  boxed(title: "Event Summary List", d.events.map(e => {
    let parts = (short-date(e.date), e.time, e.title, e.venue, e.location, e.phone).filter(x => x != "").map(lines)
    let line = parts.join(", ")
    if e.urlText != "" { line = [#line, #safe-link(e.url, brk(e.urlText))] }
    par(hanging-indent: 0.5in, line)
  }).join())
}

// ---------- calendars ----------
#let cal(year, month) = {
  let start = calc.rem(int(datetime(year: year, month: month, day: 1).weekday()), 7)
  let next = if month == 12 { datetime(year: year + 1, month: 1, day: 1) } else { datetime(year: year, month: month + 1, day: 1) }
  let days = int((next - datetime(year: year, month: month, day: 1)).days())
  let cells = range(start).map(_ => 0) + range(1, days + 1)
  while calc.rem(cells.len(), 7) != 0 { cells.push(0) }
  let key(dd) = str(year) + "-" + (if month < 10 { "0" } else { "" }) + str(month) + "-" + (if dd < 10 { "0" } else { "" }) + str(dd)
  let by-date = (:)
  for e in d.events { if e.date not in by-date { by-date.insert(e.date, ()) }; by-date.at(e.date).push(e) }
  let cell(dd) = {
    if dd == 0 { return [] }
    let out = (strong(str(dd)),)
    for e in by-date.at(key(dd), default: ()) {
      out.push(lines(e.time + " " + e.title, n: 8))
      for x in (e.venue, e.location, e.phone) { if x != "" { out.push(lines(x, n: 8)) } }
    }
    text(size: pts(th.floorSize), out.join(linebreak()))
  }
  pagebreak()
  boxed(title: "Event Schedule for " + months.at(month - 1) + " " + str(year),
    table(columns: (1fr,) * 7, stroke: 0.5pt, inset: 3pt,
      table.header(..("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat").map(s => table.cell(align: center, text(size: pts(th.floorSize), weight: "bold", s)))),
      ..cells.map(cell)))
}
#for cm in ed.calendarMonths { cal(cm.year, cm.month) }

// ---------- filler: the puzzle, then the filler section ----------
#if d.puzzle != none or entries("filler").len() > 0 { pagebreak() }
#if d.puzzle != none { boxed(title: "Mensa Moments", tree(d.puzzle.tree)) }
#section-entries("filler")

// ---------- end pieces (each on its own page), ballot, back ----------
#section-entries("end", each-page: true)
#if d.ballot != none {
  let b = d.ballot
  pagebreak()
  boxed(title: b.title,
    table(columns: (2.3in, 3in, 1.2in), stroke: 0.75pt, inset: 6pt,
      table.header([*Position*], [*Name*], [*X to select*]),
      ..b.rows.map(r => (lines(r.position), lines(r.name), [])).flatten()))
}
#if entries("back").len() > 0 {
  pagebreak()
  section-entries("back")
}
