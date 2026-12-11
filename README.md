# Wash Scanner

[![Download for Windows (v1.2.0, x64)](https://img.shields.io/badge/Download_for_Windows-v1.2.0_x64-176342?style=for-the-badge)](https://github.com/marcyueh/wash-scanner/releases/download/v1.2.0/WashScanner-Setup-1.2.0-x64.exe)

Wash Scanner helps active traders build a watchlist for their next trade while managing wash-sale exposure across taxable and Roth IRA accounts. It combines thinkorswim (TOS) statements and synced TradeStation trades to estimate which symbols have losses at risk and when their wash-sale windows clear.

**Live scanning uses the TradeStation market data API.** The scanner uses bid and ask quotes to calculate spreads, checks price and volume, and requests daily bars when the average daily volume filter is enabled. Choose **Connect TradeStation** and enter your own API client ID and client secret to sign in. You can try the scanner with fictional quotes in **Sample data**, or import a thinkorswim statement for wash-sale analysis, without connecting TradeStation.

- **Before a trade**, scan for stocks in your spread, price and volume ranges. Choose new symbols only or allow previously traded symbols within your risk limit. Roth mode checks both the buy and sell legs of a planned round trip.
- **After a trade**, review paired fills, round trips and wash-sale adjustments by symbol. The analysis tracks losses carried into taxable replacement shares, permanent IRA losses and Roth matches whose tax treatment is pending.
- **When planning a watchlist**, use the calendar to see each symbol’s estimated clearance date based on the records you’ve imported. Save a list or copy its symbols for use in your trading platform.

## Use at your discretion

Wash Scanner is for reference only. Its watchlists, clearance dates and loss amounts are estimates based on the records you supply. Missing trades, unposted fees or activity in another account can change a result. A symbol appearing on a watchlist does not guarantee that trading it will avoid a wash sale.

The app does not provide investment, tax or legal advice. Verify results against your broker statements and consult a qualified tax professional before relying on them for a filing. You are responsible for your trading and filing decisions. To the extent permitted by law, the authors and contributors disclaim liability for losses, penalties or other damages arising from use of the app or reliance on its results.

## Install on Windows

For 64-bit Windows, download **WashScanner-Setup-1.2.0-x64.exe** and its SHA-256 checksum from the [v1.2.0 release](https://github.com/marcyueh/wash-scanner/releases/tag/v1.2.0). This installer is unsigned and Windows may show an unknown-publisher warning. Compare the result of `Get-FileHash .\WashScanner-Setup-1.2.0-x64.exe -Algorithm SHA256` with the published checksum.

Run setup under your own Windows account. It includes Node.js 24.24.0 and adds **Wash Scanner** to Start. The scanner opens your default browser at `http://127.0.0.1:8726`. Keep its server window open while using it. Close that window before installing updates, then reconnect TradeStation after restarting.

**Moving from a ZIP or source copy?** Close its server first. On the **Existing workspace** page, choose the old application folder containing `.local`. Setup copies and verifies both profiles, their settings, trade history, and saved credentials before activating the new data folder. For a fresh installation leave the field blank. Setup never merges into an existing installed ledger. Windows-protected credentials require the same Windows account. Watchlists, profile names, and theme preferences stay in the same browser profile at the same address. If the launcher opens a different browser, open that address in your original browser.

Installed records live in `%LOCALAPPDATA%\WashScanner\Data`, separately from the application files. Installing updates or uninstalling the app preserves this folder. Each user supplies their own TradeStation credentials.

## Run from source

Run **Start Wash Scanner.cmd** on Windows with Node.js 22.9 or later. Alternatively run `npm start` and open [Wash Scanner](http://127.0.0.1:8726). The app includes its own scanner, statement parser and local data directory. It runs independently of SpreadDesk and has no npm dependencies.

Dark mode is the default. In **Settings → Appearance → Theme**, choose **Light** to use the original colors. The app remembers your choice for each profile in this browser.

## First scan

On your first visit, choose **Try sample data** to run a fictional scan, or **Guide my first import** to parse a statement, review it, and run a live scan. **Skip tutorial** opens the scanner. On later launches you go straight to the scanner. To revisit either path, choose **Settings → Open tutorial**.

Choose a profile in the **Profile** selector before importing. The default names are **Marc** and **Joe**. To rename either profile in this browser, open **Settings → Profiles**, edit its name and choose **Save name** beside it. **Current** marks the active workspace. Its records, watchlists and TradeStation connection stay with it. Both live profiles start empty in a fresh copy. Each profile has its own import log, trade history, wash-sale analysis, scanner settings, skip list and TradeStation connection. Import one person’s taxable and Roth statements under that same profile. You can keep the two profiles open in separate tabs. Anyone with access to the local app can switch profiles.

1. In **Settings → Data source**, choose **Sample data**. Drag the handles or type exact limits for bid–ask spread, trading volume in shares, and last price. Volume starts at 0–3,000,000 and price starts at $0–$1,000. Enter a higher price maximum to extend its slider. Valid edits save automatically for the selected profile and data mode. **Scan watchlist** applies the filters to the sample quotes.
2. **For wash-sale analysis, export the thinkorswim Account Statement CSV with both Account Trade History and Cash Balance.** Trade History supplies the executions. Cash Balance supplies the posted amounts and fees used to calculate each gain or loss. Include earlier statements if needed to establish opening positions and prior basis adjustments. Open **Statement import** from the menu, select the file, verify its time zone and account type, then click **Parse CSV**. Review the share pairing and cash reconciliation before clicking **Import into live ledger**.

   **If you already imported Today’s Trade Activity**, keep it and import the Account Statement for the same account and dates. Today’s Trade Activity provides a preliminary record of fills. It lacks Cash Balance, so it cannot complete the wash-sale calculation on its own. The importer matches overlapping executions and applies the posted cash and fees without counting those shares twice.
3. Under **Settings**, connect your own TradeStation account. Choose the callback URL registered for your Regular Web App client key. The default is `http://localhost:3001`. The scanner reserves the selected port before opening sign-in. On Windows you can remember the client key using current-user DPAPI. Session tokens stay in memory. You can also supply `TS_CLIENT_ID` and `TS_CLIENT_SECRET` in this app’s local `.env`. [TradeStation authentication](https://api.tradestation.com/docs/fundamentals/authentication/auth-overview/)
4. In **Settings → Data source**, select **Live market**. Then choose your symbol group and ranges, and press **Scan watchlist**. Enable **Average daily volume** to filter by the mean shares traded over the 20 daily bars before today’s Eastern date. A symbol needs all 20 bars to qualify. The separate **Trading volume** range uses the current quote. Matches appear in descending spread order. Copy the list or export it as CSV.

In **Trade history** and **Wash-sale analysis**, choose **Tax year** to review a year across the same saved accounts. Executions use their Eastern trade date and round trips use the closing date. Annual wash-sale matches follow the taxable loss sale, with estimated completion dates for short losses. A January replacement can change the preceding year's totals. Account coverage lists statement periods, requested broker sync dates and observed fills, including coverage for the following January 1–30. The scanner and clearance calendar always use the complete saved ledger.

Enter a ticker in **Wash-sale window** and press **Enter** or **Check symbol**. The check uses active taxable loss windows across the selected profile’s saved accounts, including short positions. It ignores all watchlist filters and manual skips. **Active window** shows the loss at risk and clearance dates. **No active window** means the saved records show no remaining loss window for the ticker entered. Previously traded symbols also show their latest recorded execution and historical disallowed loss, including any permanent IRA portion. Pending Roth amounts are shown separately. Historical adjustments can include successive transfers of the same loss. The check does not verify the listing or whether a trade is suitable. **Needs review** flags missing or unresolved records. Linked TradeStation orders refresh when connected. Keep TOS imports current and check the displayed account dates.

Live mode sweeps the Nasdaq Trader U.S. listing directory and requests TradeStation Level 1 snapshots in batches. It excludes ETFs, test issues and identifiable non-common instruments, and rejects delayed, halted, crossed or incomplete quotes. A spread is the displayed ask less bid. A quote receipt time records when the scanner fetched that batch. Earlier batches can change before the sweep finishes.

If another app occupies the selected callback port, release it or choose another registered URL. You can also ask TradeStation to register `http://localhost:8726` for the client key, then select it under **TradeStation callback URL**.

## Review your records

To reuse your TradeStation client ID and secret, open **Settings**, enter both fields and click **Save credentials**. Saving works before sign-in and while a callback port is busy. The app encrypts the pair with Windows DPAPI for the selected profile. On later visits, leave both fields empty and click **Connect TradeStation**. To replace the pair, enter both new values and save again. **Forget saved credentials** removes the saved pair and disconnects the session.

Open **Statement import → TradeStation brokerage sync** in **Live market**. If prompted, click **Connect TradeStation** and authorize **Read brokerage records**. Click **Choose brokerage account**, verify the masked account number for this profile, select its tax registration, and click **Link and sync records**. The first sync fetches current orders and approximately two years of available live history. Every five minutes while the local server is running and connected, and before live scans, it refreshes current and recent orders. **Sync records now** checks the full available history again. Reconnect after a server restart. The selected account and imported history stay local.

TradeStation supplies order summaries. The app uses executed whole shares, average fill prices, order-close times, commissions and reported routing charges or rebates. The next sync of an older linked account refreshes the available order history to recover routing fees. Multi-share orders spanning trading dates need itemized execution dates, quantities, prices and fees. The app also flags incomplete stock records and identifiable option activity for review. [TradeStation brokerage API](https://api.tradestation.com/docs/specification/)

In **Wash-sale analysis**, choose **All accounts**, **Regular** (TOS taxable), **Roth** (TOS Roth IRA), or **TradeStation**. Each view uses the combined ledger. Matches appear under each participating account, so adding individual views would count cross-account matches twice. Open windows belong to the loss account. Open replacements belong to the account carrying the adjustment.

The importer reads individual stock fills and fees from Cash Balance and links them to Account Trade History when available. Earlier stock postings identified in Profits and Losses appear in trade history with a Cash Balance label. For those records the position calculation checks for balanced quantities and a zero ending mark value as evidence of a flat opening position. Uncertain opening inventory stays in review. Overlapping statements can add execution details to cash fills already recorded.

**Wash-sale analysis** shows open loss windows, exposure for a hypothetical 100-share entry, and the first date outside each symbol’s remaining windows. Open replacements show the remaining adjusted shares and basis. Historical matches pair each sale with its replacement buy. Select a ticker to open its execution history.

**Trade history** filters by symbol, Eastern date and side. Executions show fill price, shares, net cash and realized P&L before wash adjustments. Switch to **Round trips** for weighted entry and exit prices, holding duration, win rate and net P&L after recorded fees. Each completed trip runs from flat back to flat in a single symbol and account. Round-trip date filters use the closing date.

## How to read an estimate

The scanner defaults to **New symbols only**. The broader groups can also admit a previously traded symbol once all its imported positions are flat. **Without a taxable loss** checks every closed taxable lot, including fees and basis adjustments, across the full imported history. **Within risk limit** checks the combined dollars at risk on all remaining shares in active buy and short-loss windows. The limit defaults to $0. Manual skips, unresolved records, pending IRA matches and recognizable related share classes stay excluded. Select **Skip** to exclude a ticker between imports.

**Roth mode** screens both legs of a same-day round trip. A symbol is held out while a buy could match a remaining taxable long loss or a sale could match a remaining taxable short loss. **Roth round-trip windows** shows each leg’s clearance date and the first calendar date outside both windows across the profile’s imported accounts, even without a live quote. Short windows use the estimated cover settlement date. Other exclusions and market filters still apply.

In **Trade history**, click a column heading to sort the full filtered set. Select **Disallowed loss only** for executions with a confirmed positive disallowance. In **Wash-sale analysis → By symbol**, select a ticker to inspect its executions. The summary includes all confirmed matches in the selected account view, open risk by direction, carried basis, and provisional IRA amounts.

The calculation uses FIFO disposal within each taxable account, fee-adjusted cash proceeds and costs, and U.S. Eastern trade dates. It tracks partial replacements across imported accounts, purchases within 30 calendar days on either side of a loss sale, and adjusted replacement basis through subsequent sales. Detected matches show the sale time, replacement time, matched shares and dollars. [IRS Publication 550, Wash Sales](https://www.irs.gov/publications/p550)

The model covers long and short whole-share stock and ETF trades and known ticker punctuation variants. A $0 estimate depends on complete imported records and the actual lot-selection method. Boxed positions with unconfirmed delivery, unsupported retirement account types, unpriced fills, missing opening lots and related non-stock trades are flagged for review on identifiable symbols. The scanner cannot infer omitted trades, corporate actions, reinvestments, transfers, specific-lot elections or every substantially identical security from a CSV. Add related or uncertain tickers under **Skipped symbols**. Estimates apply to entry. A subsequent losing exit and re-entry can change exposure in seconds.

Import each new export after trading. The app recalculates the current watchlist against the latest fills using the existing quote snapshot. Run the scan again for fresh quotes. Overlapping exports preserve identical same-second fills. Conflicting execution sequences surface an import error and the previous history stays intact.

Ordinary shorts use FIFO opening proceeds and fee-inclusive cover costs. The short-loss window uses estimated regular-way settlement of the cover. A sale of owned stock or a new short can match the loss. A replacement short carries the loss as a reduction in its opening proceeds. A cover that replaces an earlier long loss carries the adjustment into its cover cost. **Recalculated sales** shows the affected shares, their P&L before and after the adjustment, and how much additional loss matched onward. The FIFO model reserves each replacement share once and updates existing links when basis changes. It skips a candidate that would return an adjustment to a closing fill already in its chain and considers the next eligible shares. Historical wash-sale adjustments sum all transfers, including successive transfers of a carried loss. Still deferred shows the amount left in open taxable replacement lots. **Needs review** identifies possible boxed positions, for which the delivered shares can change the window. Confirmed historical matches before such a trade are retained. [IRS Publication 550, Short sales](https://www.irs.gov/publications/p550) · [SEC settlement cycle](https://www.sec.gov/exams/educationhelpguidesfaqs/t1-faq)

## Taxable and Roth IRA statements

Import each account from its own statement. **Detect from statement** reads the account registration in the header and shows the classification in the preview and import history. For an unrecognized registration, select the matching account type manually. Earlier **IRA / retirement** imports use the IRA treatment. Use **Other retirement · review** for a plan outside the IRA model. Import order does not affect the calculation. The app replays the combined executions in time order.

An eligible IRA purchase can replace a taxable loss share up to 30 calendar days before or after the sale. For preceding purchases the matcher uses remaining eligible replacement lots. The matched loss is permanently disallowed and the IRA basis stays at its original amount. Selling inside the IRA does not create a deductible loss for matching. **Matched Roth sales – tax treatment pending** lists taxable short losses already paired with Roth sales. Short covers from May 28, 2024 use estimated T+1 settlement. The matched amount is reported separately from permanent IRA loss. **Matched lots** identifies permanent IRA matches and deferred taxable matches. [IRS Revenue Ruling 2008-5](https://www.irs.gov/pub/irs-drop/rr-08-05.pdf)

In **Wash-sale analysis**, **Permanent IRA loss** shows losses matched to IRA buys. **Open windows** shows remaining loss shares and the potential additional disallowance on a hypothetical 100-share buy.

## Local storage and tests

Normalized fills, hashed account identifiers, import filenames and scan criteria are stored in the installed data folder or, when running from source, this project’s `.local` folder. Raw CSV files are read during import. Sample fills and quotes are kept separate from imported records. The loopback service requests market-data access and has no order execution endpoints.

Marc continues to use the original files directly under `.local`, including any saved TradeStation key or credentials configured in the app’s `.env`. Joe’s files and saved key are stored under `.local/joe`.

Run `npm test` for the calculation, importer and scanner regression tests.
