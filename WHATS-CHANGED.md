# What's changed

This page lists the changes to ny-data-registry-mcp that a reader would notice: new tools, new data, and corrections when the server gave a wrong answer. Newest first. Routine data refreshes are not listed. For datasets that are new on New York's open data portals, ask the server's whats_new tool; this page is about the server itself.

- **History begins:** 2026-11-05, the first release. Corrections made before this date may be missing.
- **Data refresh:** The list of New York data sources is checked for a newer copy each time the server starts. The index of datasets and columns is published by hand as a GitHub release; the first is from 2026-11-05.

To report a bug in this server or ask for a new feature, [open an issue on GitHub](https://github.com/BetaNYC/ny-data-registry-mcp/issues).

## 2026-12-31: Long answers stop at a sensible size

- **Tags:** MCP
- **What changed:** Three answers could be so long that an AI app cut them off or lost track of your conversation: what is new on the data portals, which datasets can be joined, and the details about BetaNYC's list. They now stop at about the same size as a dataset search. They still give the full counts, and say how to get the next rows. Also fixed: when the server's first download was cut off, for example because you closed your AI app, the next start could wait up to 15 minutes. It now starts again right away.
- **Who it affects:** Anyone who asks what is new or what can be joined. If you wrote a program that reads `portals_detail`, the release notes say what to change.
- **MCP version:** [ny-data-registry-mcp 0.7.0](CHANGELOG.md#070--2026-12-31)
- **More detail:** [The issue](https://github.com/BetaNYC/ny-data-registry-mcp/issues/55)

## 2026-12-29: The server can show short notes from BetaNYC

- **Tags:** MCP
- **What changed:** This tool can show short notes from BetaNYC. Urgent notes tell you when a data source is down, when maintenance is planned, or when there is a newer version. We recommend keeping these on. Without them, you may not know an answer is out of date. News notes are limited. They share BetaNYC events and calls to take part, like NYC Open Data Week. To turn off news, set BETANYC_NOTICES to "urgent". To turn off everything, set it to "off". The tool only downloads our list of notes. It never sends us your question. Also changed: some answers were so long that an AI app could cut them off or show nothing. Ask what changed, and you get the newest changes, with a count of the older ones and how to see them.
- **Who it affects:** Anyone who runs this server on their own computer.
- **MCP version:** [ny-data-registry-mcp 0.6.0](CHANGELOG.md#060--2026-12-29)
- **More detail:** [How the notes work](README.md#notes-from-betanyc)

## 2026-12-23: Wrong portal names and impossible dates now say so

- **Tags:** MCP, Correction
- **What changed:** Asking for datasets, topics or recent changes on a portal the server does not know showed zero datasets, which looked like an empty portal. It now says the portal is not known. A portal BetaNYC lists but whose datasets are not in the index says that too. Topic counts for a government, such as the City's technology office ("oti"), now count all its data sites. Recent changes on a portal whose last read failed, was partial, or is older than the date you asked about now say what cannot be seen, with the date of the copy. Searching for sources in a place with a word that matches nothing now finds nothing, instead of listing every source for that place. A portal name written without its space, such as "OpenData Buffalo", is found. Dates that do not exist, such as February 30, and download formats the server does not know are refused.
- **If you used the old numbers:** If an answer said a portal had no datasets, no topics or no recent changes, check the portal's name and ask again.
- **Who it affects:** Anyone who asks about one portal by name. If you wrote a program that reads `export.uri` from a dataset search, read `export.path` instead; the release notes say how.
- **MCP version:** [ny-data-registry-mcp 0.5.0](CHANGELOG.md#050--2026-12-23)
- **More detail:** [The issue](https://github.com/BetaNYC/ny-data-registry-mcp/issues/59) · [Release notes](CHANGELOG.md#050--2026-12-23)

## 2026-11-19: Tools say they only read, and answers name their source and date

- **Tags:** MCP
- **What changed:** Every tool now tells your AI app that it only reads, and every answer names where its data comes from, gives a link and says how current it is. Long lists stop at a sensible size and say how to see the rest, such as a place's sources (25 per list unless you ask for more) and a dataset's columns (100 at a time). When something goes wrong, such as a dataset or place the server does not know, the answer is marked as an error and says what to try next. A check on a portal asks it once, and when the portal does not answer, the reply still says whether that matches BetaNYC's list. When you give a web address to check, the server checks a portal only when the address clearly belongs to one; when several governments share that website, it lists them and asks you to pick. Answers about datasets, including their counts and groups, now say plainly that BetaNYC modified them: each comes from BetaNYC's copy of a portal's catalog, which is not the official record, and the answer names that portal, the official record, by the same name the server uses when you ask where its data comes from, or by the portal's own name when the server has no entry for it yet. Answers from BetaNYC's list of data portals say that BetaNYC made the list. Asking where the data comes from now gives a short list first, with each source's name and publisher; ask about one source, or one tool, for the full detail. No answer shows the folders on your computer by name: your home folder reads as ~.
- **MCP version:** [ny-data-registry-mcp 0.4.0](CHANGELOG.md#040--2026-11-19)

## 2026-11-13: Dataset search gives the whole answer in one call

- **Tags:** MCP
- **What changed:** A dataset search now counts every match, with no cap. When the matches do not all fit in one reply, the server counts them by portal, lists the best ones, and saves the full list as a CSV file on your computer. Each result is shorter by default: name, portal, type, update date, link and formats. Ask for full detail to get the description, API endpoint and the rest, as before. The old total_candidates number, which stopped at 400, is gone; total_matches replaces it. A search for "tax lot" now also finds map layers named just "Parcels", and three synonyms that pulled in wrong results were removed.
- **MCP version:** [ny-data-registry-mcp 0.3.0](CHANGELOG.md#030--2026-11-13)
- **More detail:** [Release notes](CHANGELOG.md#030--2026-11-13)

## 2026-11-13: A What's changed record, and two tools that explain the server

- **Tags:** MCP
- **What changed:** Two new tools let your AI assistant answer "what has changed in this server?" and "who built this?" with links to BetaNYC and to the place to report a bug in this server or ask for a new feature. The first reads this page. The tool for datasets that are new on the portals, whats_new, is unchanged.
- **MCP version:** [ny-data-registry-mcp 0.2.0](CHANGELOG.md#020--2026-11-13)
- **More detail:** [Release notes](CHANGELOG.md#020--2026-11-13)

## 2026-11-05: First release, with nine tools that find New York open data

- **Tags:** MCP
- **What changed:** The first version, published on npm, had nine tools. Five answer from BetaNYC's list of 140 New York data sources: which sources cover a place or topic, how to query one, and whether it still answers. Four search an index of the datasets and columns on those portals, find datasets that share a join key such as BBL or census tract, and list datasets added or changed since a date. The server downloads the index on first run.
- **MCP version:** [ny-data-registry-mcp 0.1.0](CHANGELOG.md#010--2026-11-05)
- **More detail:** [Release notes](CHANGELOG.md#010--2026-11-05) · [The release on GitHub](https://github.com/BetaNYC/ny-data-registry-mcp/releases/tag/v0.1.0) · [The package on npm](https://www.npmjs.com/package/@betanyc/ny-data-registry-mcp)

## 2026-11-05: An index of 9,569 datasets from 35 New York data portals

- **Tags:** Data
- **What changed:** The first published index holds the titles, descriptions, column names and types, formats and links of 9,569 datasets and 185,352 columns on 35 Socrata and ArcGIS portals. It holds no dataset contents and no row counts. About 1,163 ArcGIS datasets did not have their columns yet, and portals with no API, those that need a key or an account, and a few others were left out.
- **More detail:** [The index release](https://github.com/BetaNYC/ny-data-registry-mcp/releases/tag/index-2026-11-05) · [The dataset index](README.md#the-dataset-index)
