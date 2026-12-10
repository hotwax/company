# NetSuite setup and management screens

This design follows the rule in
[Business between the client's own companies](https://github.com/hotwax/mantle-netsuite-connector/pull/763):
the OMS manages operations, not accounting. It sends NetSuite the true facts. The ledger, the
accounting record, lives in NetSuite, and the client's finance team owns it.

## 1. Overview

### 1.1 Objective

One NetSuite area in the Company app, where a Customer Success Manager sees all of a client's
NetSuite subsidiaries. A subsidiary is one company of the client inside its NetSuite account, such
as US or Canada. Each subsidiary owns its own stores and warehouses. The Customer Success Manager
reviews the client's companies and locations against NetSuite, and saves them. Then they set up
each store's flows, and check every day that they work.

### 1.2 Problem

Today a Customer Success Manager has no single place that says what is set up, what is missing,
and what is broken.

- The NetSuite page is a list of setting buttons. Nothing says what to do first, or what is done.
- The NetSuite login is entered in an old Moqui admin screen, outside the Company app.
- NetSuite location ids are set one facility at a time, on each facility's page.
- Jobs are switched on in a generic job screen, in an order that lives in a document.
- Nothing reads the client's subsidiaries, locations and departments from NetSuite. The
  subsidiary id is typed on each product store, and can disagree with the id on the company's
  organization.
- A client with several subsidiaries, such as US and Canada, cannot see one subsidiary's setup
  apart from the others.
- After go-live there is one count card, which shows "Unavailable", and the order push rules. Records
  that failed to sync cannot be seen.

### 1.3 Success criteria

- A Customer Success Manager sets up a new client without leaving the Company app.
- Any colleague sees the same setup state, because it is read from the server.
- A record that failed to sync is found, fixed and sent again from the app.

## 2. Scope

### 2.1 In scope

The seven screens below, and the server additions they need.

### 2.2 Out of scope

- Deploying NetSuite scripts. The NetSuite Admin does that in NetSuite.
- The Shopify side of each flow. It stays in the Shopify area.

## 3. Background

The requirements are four setup stories in mantle-netsuite-connector:

- [NetSuite subsidiaries and their setup in the OMS](https://github.com/hotwax/mantle-netsuite-connector/pull/761)
- [Setting up NetSuite for a new client](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/new-client-setup/setting-up-netsuite.md)
- [Setting up products for a new client](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/product-data/setting-up-products.md)
- [Setting up inventory for a new client](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/inventory/setting-up-inventory.md)

Two more documents hold rulings this design follows:

- [Orders and returns across companies](https://github.com/hotwax/mantle-netsuite-connector/pull/762)
- [Business between the client's own companies](https://github.com/hotwax/mantle-netsuite-connector/pull/763)

A client can have more than one subsidiary in NetSuite. Each subsidiary owns its own locations. A
location (a facility in the OMS) is a store or a warehouse. In the OMS, each company of the client
is an organization. An organization is the OMS record for one of the client's own companies. It
holds the NetSuite subsidiary id. Each location is owned by its company's organization.

A product store is the OMS record for one shop of the client, such as the US web store. It belongs
to a company by its locations:

- A store's product store belongs to the company that owns the store location. That company sells
  each store sale.
- A web store belongs to the company that owns its home location. The home location is where the
  web store books all its orders. That company sells each web sale.

Setting up NetSuite for a new client switches on the jobs one store at a time (step 10). So the
user first chooses a
subsidiary, then works on its stores' flows. The NetSuite connection is shared by all
subsidiaries. Each flow of a store has its own go-live date. HotWax moves it when a new version of
that flow's sync is released.

The screens follow the app's Shopify area, so users meet patterns they already know:

- The Shopify connection page has a "Configuration" section, then one section per area, with a
  status card for each main flow and link cards below it.
- Each Shopify flow page opens with a setup step list (Inventory sync: "0 of 4 setup steps
  complete"), then shows monitoring, key dates, history and job runs.
- Order sync creates its job paused, and an administrator activates it.

They also take three habits from Celigo, the tool many NetSuite clients use for Shopify and NetSuite:

- Each flow shows at a glance whether it is on, when it last ran, and how many records failed to sync.
- Values are mapped by picking NetSuite's own records by name, not by typing internal ids.
- Each record that failed to sync can be sent again, or resolved with a note.

What the current NetSuite page settings feed today:

| Page | Read today by | Place in the new screens |
|---|---|---|
| Orders pending sync | The current order push queue | Orders flow card |
| Order sync monitoring | The current order push rules | Orders flow page |
| Shipping methods, Payment method, Departments | Current order, deposit and return code | The Mapping page (4.6) |
| SFTP | NetSuite scripts that write files | Configuration |
| Inventory variances | The store adjustment job (the reasons only) | Stock flow |
| Product Store and subsidiary | Only the old order file feed and the transfer order file | Rework into the setup review (4.2), which sets each location's owner |
| Price level | Only the old order file feed | Check whether the current push needs it |
| Discounts | Only one client's old return sync | Rework to save the default discount item the current push reads |
| Sales Channel | No reader found in the connector or client code | Check before keeping |

## 4. The screens

Each screen says who opens it, what they want to know in that order, and where the page answers it.

### 4.1 NetSuite home

Replaces today's NetSuite page. It lists the client's subsidiaries, as NetSuite has them. The user
picks one to work on.

Opened by the Customer Success Manager, during setup and every day.

The setup story is in
[NetSuite subsidiaries and their setup in the OMS](https://github.com/hotwax/mantle-netsuite-connector/pull/761),
section 2. This page starts it with the "Review setup" button (4.2). Every day, the Customer Success
Manager uses this page to see which subsidiary has failures.

| Question, in order | Where the page answers it |
|---|---|
| Is the OMS connected to NetSuite, sandbox or production? | Top card, shared by all subsidiaries: "Connected to sandbox 1234567-sb1, tested 22 Nov", or "Not connected", with a Connect button |
| Which subsidiaries does this client have? | A list read from NetSuite, by name and NetSuite id, such as US (1) |
| Is each one set up in the OMS? | Each row shows "Set up", "Not set up" or "Skipped (accounting only)" |
| What does each one own? | Each row shows how many locations it owns, and its stores |
| Which one needs me today? | Each row shows its flows' state and today's failures |
| How do I set up the subsidiaries, or check them again? | A "Review setup" button. It opens the review (4.2) |
| How do I work on one? | Tap the row. It opens that subsidiary's page (4.3) |
| Where are the shared settings? | A "Configuration" section: Connection (4.4), File server (SFTP), mappings (4.6) |

The three statuses:

- Set up: the OMS organization matches NetSuite, with no change to make and nothing that stops a save.
- Not set up: NetSuite has the subsidiary. The OMS has no organization for it, more than one, or one that differs from NetSuite.
- Skipped (accounting only): the subsidiary exists only for accounting, so it gets no
  organization. Example: an elimination subsidiary. It removes sales between the client's own
  companies from the group report, and never sells.

#### Layout

```
┌──────────────────────────────────────────────────────────────────┐
│ NetSuite                                         [Review setup]  │
├──────────────────────────────────────────────────────────────────┤
│ Connected to sandbox 1234567-sb1, tested 22 Nov                  │
│                                                                  │
│ Subsidiaries                                                     │
│ Subsidiary       Status       Locations  Stores     Failed today │
│ US (1)           Set up           3      US Web          3  ›    │
│                  Flows: 4 on, 1 paused                           │
│ US stores (2)    Set up          12      US Retail       0  ›    │
│                  Flows: 2 on, 3 setup required                   │
│ Canada (13)      Not set up       0      None               ›    │
│ Elimination (5)  Skipped (accounting only)                  ›    │
│                                                                  │
│ Configuration                                                    │
│ Connection · File server (SFTP) · Mappings                       │
└──────────────────────────────────────────────────────────────────┘
```

- The top card is shared by all subsidiaries.
- Each row is one subsidiary, with its name and NetSuite id.
- "Locations" counts the OMS locations that the subsidiary's organization owns.
- "Stores" lists the product stores that belong to the subsidiary.
- The flows line shows the state of those stores' flows. "Failed today" adds up their failures.
- Tapping a row opens its subsidiary page (4.3).

### 4.2 Review setup

One screen where the Customer Success Manager checks the client's companies and locations against
NetSuite, and saves them. It follows steps 2 to 7 and step 9 of the setup story in
[PR 761](https://github.com/hotwax/mantle-netsuite-connector/pull/761).

Opened by the Customer Success Manager, from the "Review setup" button on the NetSuite home. The
first review comes before any flow is switched on. A later review shows what the OMS still has
to change to match NetSuite.

How the review works:

1. Company reads four lists from NetSuite: subsidiaries, locations, departments and Global
   Inventory Relationship records. A Global Inventory Relationship record says which company may
   ship from, or take returns at, another company's locations.
2. Company proposes the OMS setup, and compares it with what the OMS has now.
3. The Customer Success Manager makes the choices NetSuite cannot make.
4. Company warns about anything that looks wrong.
5. The Customer Success Manager saves, one record at a time, and gives a reason. Company records
   who saved, when, and why.

| Question, in order | Where the page answers it |
|---|---|
| What does NetSuite have? | Four sections: Subsidiaries, Locations, Departments and Location sharing. Each row is one NetSuite record, with its name and id |
| What does the OMS have now? | Each row shows the OMS record beside it, such as a location's owner |
| What will change? | Each row's status: Matches, New, Differs or Cannot save, with the changes listed on the row |
| Which NetSuite location is this OMS location? | A "NetSuite ID" choice, on an OMS location that has no NetSuite id |
| Which subsidiaries does the client use? | A select box on each subsidiary row that differs. An accounting-only subsidiary is listed as one the OMS does not use |
| Which companies share locations? | The Location sharing section. Its rows are for review only |
| What looks wrong? | A warning under the row |
| How do I keep my choices? | Select the rows and press "Use NetSuite". The page asks for a reason, then saves each row in turn |
| Who changed a row last? | Each row shows who changed it last, when, and the reason, from the audit log |

The statuses:

- Matches: the OMS has what NetSuite says.
- New: NetSuite has the record. The OMS does not have it yet.
- Differs: the OMS has the record with another value. Example: the OMS says US (1) owns the New
  York store. NetSuite says US stores (2) owns it. The Customer Success Manager picks "Use
  NetSuite".
- Cannot save: a rule stops the save, such as two OMS organizations holding one NetSuite id. The
  row says why. The fix is by hand, or by saving a company on the Subsidiaries tab.

What each section shows. A role says what an organization is. Internal Organization means one of
the client's own.

| Section | From NetSuite | In the OMS now | What Company proposes | The choice |
|---|---|---|---|---|
| Subsidiaries | Name, id, parent, active or not | The organization with that subsidiary id, and its parent | An organization with the roles Internal Organization and Subsidiary, placed in the company tree. A company with companies under it also has the role Parent Organization. An accounting-only subsidiary is marked "Skipped" | Which subsidiaries the client uses |
| Locations | Name, id, subsidiary, active or not | The OMS location with that NetSuite id, and its owner | The owner is the organization of the location's subsidiary | Which NetSuite location an OMS location is, when it has no NetSuite id |
| Departments | Name, id, active or not | The organization with that department id | An organization with the roles Internal Organization and Department, under its company | "Use NetSuite" makes or fixes the department organization. A store's own department is set on the Mapping page, Facilities group |
| Location sharing | The originating company, the inventory company, the locations that may ship, and the locations that may take returns | Nothing | Nothing. Save does not change it | None. The Customer Success Manager reviews each pair |

The warnings, from step 6 of the setup story:

- An OMS location points to an inactive NetSuite location.
- Two OMS locations point to the same NetSuite location.
- A name and an id disagree. Example: the OMS location "Toronto store" has NetSuite id 21. NetSuite
  names location 21 "Montreal store".

When the client has one legal company, the review proposes one organization. It owns every
location.

#### Layout

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Review setup                                                  │
├──────────────────────────────────────────────────────────────────┤
│ Subsidiaries   [Locations]   Departments   Location sharing      │
│                                                                  │
│ OMS location       OMS company        NetSuite company   Status  │
│ [x] New York store US (1)             US stores (2)      Differs │
│     Last changed by Priya, 24 Nov 2026. Canada goes live         │
│ OMS locations with no NetSuite id                                │
│ Toronto store                          [NetSuite ID]     New     │
│                                                                  │
│ 1 selected                                  [Use NetSuite]       │
└──────────────────────────────────────────────────────────────────┘
```

- The four sections are tabs. The sketch shows Locations.
- Each row shows the OMS location, its OMS company, the company NetSuite uses, and the status.
- Rows that match, rows the OMS does not use, and rows to fix by hand sit in sections below.
- "Use NetSuite" asks for one reason, then saves each selected row in turn. If one fails, the
  message says what was saved, what failed and what was not tried.

### 4.3 Subsidiary page

One page per subsidiary. It sits between the NetSuite home and the flow pages. It shows the
subsidiary's locations, its stores, and each store's flows.

Opened by the Customer Success Manager, from a row on the NetSuite home.

The title names the subsidiary and its NetSuite id, such as "US (1)".

| Question, in order | Where the page answers it |
|---|---|
| Which locations does it own? | A "Locations" card: each OMS location its organization owns, with the NetSuite id |
| Does NetSuite agree with each owner? | Each location shows "Matches", or "Differs" with a link to the review (4.2) |
| Which stores belong to it? | A "Stores" card: each product store whose home location or store location it owns. Example: "US Web", home location Newark warehouse (7) |
| Which flows of each store are on? | Under each store, one status card per flow, in sections: "Products and Inventory" (Products, Stock, Transfers), "Orders and fulfillment" (Orders, Shipments from NetSuite), "Returns". Each card shows On, Paused or Setup required |
| When did each flow last run? | Each card shows the last run |
| What failed to sync today? | Each card shows what is pending sync and what failed to sync today |
| What still needs setting up? | A "Setup required" badge on the flow card, with the count of missing steps, such as "2 of 6 missing" |
| How do I work on one flow? | Tap the card. It opens that flow's page, such as Orders (4.5) |

#### Layout

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  US (1)                                                        │
├──────────────────────────────────────────────────────────────────┤
│ Locations                                Owner in NetSuite       │
│ Newark warehouse (7)                     Matches                 │
│ Dallas warehouse (8)                     Matches                 │
│ New York store (22)                      ! Differs     Review ›  │
│                                                                  │
│ Store: US Web · home location Newark warehouse (7)               │
│                                                                  │
│ Products and Inventory                                           │
│ Flow          State             Last run  Pending  Failed today  │
│ Products      [On]              10:15        0          0        │
│ Stock         [On]              10:00        0          0        │
│ Transfers     [Setup required]  2 of 6 missing                   │
│                                                                  │
│ Orders and fulfillment                                           │
│ Orders        [On]              10:30       12          3        │
│ Shipments     [Paused]          22 Nov       4          0        │
│ from NetSuite                                                    │
│                                                                  │
│ Returns                                                          │
│ Returns       [Setup required]  4 of 6 missing                   │
└──────────────────────────────────────────────────────────────────┘
```

- Each store is one block, with its flow cards. A subsidiary with two stores shows two blocks.
- Each row in a block is one flow card. The arrow goes back to the NetSuite home.
- A flow that is not set up shows its count of missing steps in place of the counts.
- "Review" opens the review (4.2).

### 4.4 Connection

A page under Configuration, like Shopify's "API credentials".

Opened by the Customer Success Manager, with the client's NetSuite Admin.

| Question, in order | Where the page answers it |
|---|---|
| Which NetSuite account is this, sandbox or production? | The account id field, with a Sandbox or Production label read from the id |
| Is the login right? | Four fields (account id, consumer key, certificate id, private key) and a "Test connection" button. The result shows next to the button |
| Can the OMS see what it needs? | After a good test, the page lists any HotWax script or field that the client's NetSuite does not have, by name, such as `custbody_hc_order_id` |

### 4.5 Flow page: Orders

The Orders flow page, one per store. The user reaches a store through its subsidiary page (4.3).
It is the first flow page. The other flows use the same layout when their turn comes.

The flow and its steps are in
[NetSuite flows: Orders](https://github.com/hotwax/mantle-netsuite-connector/blob/docs/netsuite-flows/docs/netsuite-flows/netsuite-flows.md#orders).
Each step is one job. It sends the records that are ready, in one batch.

Opened by the Customer Success Manager: during setup, and every day after go-live.

Example: the store is US. Its Orders flow goes live on 1 December 2026. The client sends customers,
but does not move orders between locations.

| Question, in order | Where the page answers it |
|---|---|
| What does this store send? | The step list. Each step shows its name, what it sends, and whether it is required or the client's choice. The user turns each optional step on or off for this store |
| From which date? | A "Key dates" card, with one sentence: "Orders placed after 1 Dec 2026". The user changes the date here |
| Why did the date move? | The "Key dates" card keeps each earlier date, with who moved it, when and why, such as "new order sync released" |
| What else does this store pick? | Under the date, any other condition of the store's rules, read-only. Example: "Only orders from the web sales channel" |
| Is setup complete? | The setup list. Each item is marked done or missing, with a link to the page that fixes it |
| Is it on? | A "Switch on" button. It shows the missing setup items as warnings, but does not block |
| Is it working? | After switch-on, four counts for each step, each linking to its list (4.7) |

#### The step list

| Step | What it sends | Required? | Store's rules |
|---|---|---|---|
| Customer | The buyer, before the first order | Client's choice | Order rules |
| Sales order | The order | Required | Order rules |
| Payment | The payment, as a customer deposit | Required | Payment rules |
| Exchange payment | The payment of an exchange order | With exchanges | Payment rules |
| Refund | Money back for a cancelled order | Client's choice | Payment rules |
| Store shipment | A store hands over or ships the order | Client's choice | Order rules |
| Cancelled line | Closes a cancelled item's line | Client's choice | None: shared by all stores |
| Order change | A change to an order NetSuite has | Client's choice | None: shared by all stores |
| Order moved | The order moves to another location | Client's choice | None: shared by all stores |

The last three steps have no store rules. One job serves every store. So the page marks them
"Shared by all stores". Switching one on or off for this store changes it for every store, and the
page says so before it acts.

Without the Customer step, each order goes to one NetSuite customer per selling facility. The page
says this next to the step.

#### The go-live date

The flow has one go-live date for the store. The store's rules are kept in two rule groups: order
rules and payment rules. A rule group is the store's list of conditions for a step. The date is one
condition in each group.

So when the user changes the date, the page writes it into both groups, as one change with one
reason. The history keeps both groups' earlier dates as one entry.

A condition the page cannot write as a sentence is shown read-only, as stored. Only HotWax changes it.

#### The setup list

The items from the flow's "Before switching on" list:

1. The NetSuite login is saved and tested. All stores share it. Link: Connection (4.4).
2. Products have NetSuite item ids. Shows how many do not. Link: the Products flow.
3. Stores and warehouses have NetSuite location ids. Shows which do not.
4. Shipping methods, payment methods, tax codes and special items are mapped. Shows how many OMS
   values have no mapping. Link: Mapping page (4.6).
5. Each chosen step has its template, the root node that builds the record for NetSuite.
6. The go-live date is set. Done on this page.
7. The store's jobs exist, paused. The page creates them when the steps are chosen.

A missing item is a warning. The Customer Success Manager may still switch the flow on, because
some data in NetSuite or the OMS may not apply to this flow.

#### Switching on

The "Switch on" button starts the jobs of the chosen steps in this order:

1. The send and poll jobs, which carry each batch to NetSuite and read its answer. They are shared
   by all stores, so this happens only once.
2. Customer, when chosen.
3. Sales order.
4. Payment, then Refund and Exchange payment.
5. Store shipment, Cancelled line, Order change and Order moved, when chosen.

The order is a safe default, not a rule. A step finds nothing until the step before it has a
NetSuite id. Example: a payment waits until its order is in NetSuite.

The page records who switched the flow on, when, and which setup items were missing.

A "Pause" button stops the store's jobs. Shared jobs keep running while another store uses them.

#### Is it working

Four counts for each step, for this store:

| Count | What it means | Example |
|---|---|---|
| Failed to sync | NetSuite would not take the record. Each one keeps its error | Order 1001: "Invalid item 2411-101-G" |
| Stuck | A batch took the record and has no answer after one day | Payment of order 1002, sent 3 Dec |
| Pending sync more than one day | The record is due but still waits | Order 1003 waits for a NetSuite item id |
| Not picked | The record is due and placed after the go-live date, but the store's other rules leave it out. It never goes | Order 1004, from a sales channel the rules leave out |

Each count links to its list (4.7).

#### Layout

The page has two modes, as Shopify's Inventory sync and Order sync pages do. The title bar shows
the flow and the store, such as "Orders · US", with the flow's state as a badge.

During setup, the page shows "Setup required" and splits in two, as Inventory sync's first-time
setup does:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Orders · US                                  [Setup required] │
├──────────────────────┬───────────────────────────────────────────┤
│ Progress             │ Go-live date                       [Done] │
│ 5 of 8 setup steps   │ Orders and payments before this date      │
│ complete             │ never go to NetSuite.                     │
│                      │                                           │
│ 1 Choose steps    ✓  │ Orders placed after 1 Dec 2026     [Edit] │
│ 2 Go-live date    ✓  │ Also: only orders from the web            │
│ 3 NetSuite login  ✓  │ sales channel              Set by HotWax  │
│ 4 Product ids     !  │                                           │
│ 5 Locations       ✓  │ Date history                              │
│ 6 Mappings        !  │ 1 Dec 2026: set by Priya, 24 Nov,         │
│ 7 Templates       ✓  │ first go-live                             │
│ 8 Switch on       ○  │                          [Back]  [Next]   │
└──────────────────────┴───────────────────────────────────────────┘
```

- The left side is the step list. Steps 1 and 2 are the store's choices. Steps 3 to 7 are the
  setup list. Step 8 is the "Switch on" button.
- Each step shows done (✓), missing (!) or not started (○). A missing step is a warning, not a block.
- The right side is one card for the chosen step, with "Back" and "Next".
- On a phone, the step list becomes a step picker above the card.

After switch-on, the badge shows "On" and a "Pause" button. The page shows, top to bottom:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Orders · US                                   [On]  [Pause]   │
├──────────────────────────────────────────────────────────────────┤
│ ! Switched on with 2 setup items missing: 14 products have no    │
│   NetSuite id, 1 payment method has no mapping.                  │
│                                                                  │
│ Steps                                          Last run 10:30    │
│ Step                     Failed  Stuck  >1 day  Not picked       │
│ Customer                   0       0      0        0             │
│ Sales order                3       0     12        2             │
│ Payment                    0       0      5        0             │
│ Exchange payment           0       0      0        0             │
│ Refund                     0       0      0        0             │
│ Store shipment             0       0      0        0             │
│ Cancelled line [Shared by all stores]                            │
│                            0       0      0        –             │
│ Order change · off         –       –      –        –             │
│ Order moved · off          –       –      –        –             │
│                                                                  │
│ Key dates                       │ Setup                          │
│ Go-live: orders placed after    │ Product ids       14 missing   │
│ 1 Dec 2026               [Edit] │ Mappings           1 missing   │
│ Switched on: Priya, 1 Dec 2026  │ Login, locations,              │
│                                 │ templates               Done   │
└──────────────────────────────────────────────────────────────────┘
```

- The banner shows only while a setup item is missing.
- The steps card has one row per step and the four counts. A count above zero is colored: red for
  "Failed", amber for the others. Each count opens its list (4.7).
- A step the store does not send is greyed out, with "off" and dashes.
- A step shared by all stores carries the "Shared by all stores" label. Its "Not picked" count is a
  dash, because it has no store rules.
- "Key dates" and "Setup" sit side by side, and stack on a phone.

#### Screens in the app

The flow's workflow lives in the app's code, not in the database. No data row lists a flow's
steps, their order, or what each step shows. The screens know them.

The page follows the app's Product sync pattern:

1. One route per flow and store: `/netsuite/stores/:productStoreId/orders`.
2. The page loads one of two sub-screens. Before switch-on it loads the setup view. After switch-on
   it loads the monitoring view.
3. The setup view holds the 8 setup steps as a fixed list in code. Each step is its own component.
   Picking a step loads its component beside the list.
4. The monitoring view holds the 9 Orders steps as a fixed list in code. Each row is its own
   component, and asks the server for its own counts.
5. A count opens that step's "Failed to sync" list (4.7), on its own route. A small detail, such as
   one record's error, opens in a modal.

Inventory sync puts its setup and monitoring in one large view. The Orders page keeps them apart,
as Product sync does.

### 4.6 Mapping page

The page maps each OMS value to the client's NetSuite record. Example: the shipping method
"Standard" maps to NetSuite ship method "UPS Ground (2830)". The sync puts 2830 on each order
shipped "Standard".

The story is
[Mapping OMS values to NetSuite](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/netsuite-mappings/mapping-values.md).
This page does its steps 3, 4, 5 and 7, and asks the reason that step 13 keeps. The kinds it
covers are in
[mapping-kinds.md](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/netsuite-mappings/mapping-kinds.md).

Opened by the Customer Success Manager: the HotWax Customer Success Manager, or the client's power
user. The client's NetSuite Admin tells them which NetSuite record each value means. The user
reaches the page from "Mappings" in the Configuration section of the NetSuite home (4.1), and from
the "Mappings" setup item of a flow page (4.5).

One OMS value has one mapping for the whole client. Every store uses it. So the page has no store
choice.

The page reads OMS data through GraphQL and NetSuite's lists through the connector's REST paths.
It saves through the connector. Expert User, 9 Dec 2026: "read through GraphQL, connector only
saves."

The page has two levels:

1. The Mappings list: one row per kind of mapping, such as Shipping methods.
2. The kind page: one row per OMS value of that kind, such as each shipping method.

| Question, in order | Where the page answers it |
|---|---|
| Which kinds still need mappings? | The Mappings list. Each kind shows "Missing" or "Ready", and a line such as "3 of 15 not mapped" |
| Which OMS values of this kind have no mapping? | The kind page lists every OMS value from the OMS master data. Unmapped values come first |
| How many are mapped? | A count at the top of the kind page, such as "12 / 15" |
| What is each value mapped to? | A chip on the row with the NetSuite name and id, such as "UPS Ground (2830)" |
| How do I map a value? | Tap "+ NetSuite ID" or the chip. A modal lists NetSuite's active records of that kind. Search, pick one, save, then give the reason |
| What if the NetSuite field takes free text? | The same tap opens a box for the value and the reason |
| Is a saved mapping still valid? | A warning on the row when its NetSuite record is inactive or gone |
| How do I remove a mapping? | The close icon on the chip, then the reason |

#### The parts, and the markup each one copies

Every part copies a page that exists in the Company app today. File paths are under `src/`.

| Part | Copies | File and element |
|---|---|---|
| Mappings list: header | The NetSuite mapping pages | `views/ShipmentMethods.vue`: `ion-header` > `ion-toolbar` with `ion-back-button default-href="/netsuite"` and `ion-title` |
| Mappings list: one card of kinds | The "Order mapping readiness" card | `views/ShopifyOrderSyncConfigure.vue`: `ion-card` > `ion-card-header` > `ion-card-title`, then `ion-list lines="full"` |
| Mappings list: one row per kind | A row of the same card | `views/ShopifyOrderSyncConfigure.vue`: `ion-item button detail`, `ion-icon slot="start"` (`checkmarkCircleOutline` success or `alertCircleOutline` warning), `ion-label` with a `p` line, `ion-badge slot="end"` "Ready" or "Missing" |
| Kind page: header | The NetSuite mapping pages | `views/ShipmentMethods.vue`: `ion-back-button` and `ion-title`. The back button goes to the Mappings list |
| Kind page: what the kind is for | The intro of the mapping pages | `views/ShipmentMethods.vue`: `div.header` > `ion-item lines="none"` with `shieldCheckmarkOutline` and `ion-label` with a `p` line |
| Kind page: the count | The "Mapped variants" line | `components/ShopifyProductMappingsModal.vue`: `ion-item` > `ion-label` and `ion-note slot="end"` "12 / 15" |
| Kind page: search | The Carriers page | `views/Carriers.vue`: `ion-searchbar` at the top of `ion-content` |
| Kind page: loading | The mapping pages | `views/ShipmentMethods.vue`: `div.list-item` rows with `ion-skeleton-text animated` |
| Kind page: a list fails to load | The Carriers page | `views/Carriers.vue`: `ion-item color="danger"` with the message and a "Retry" `ion-button` |
| Kind page: one row per OMS value | The mapping rows | `views/ShipmentMethods.vue`: `div.list-item` > `ion-item lines="none"` with the value's name and a `p` with its id |
| Kind page: a mapped value | The NetSuite ID chip | `views/ShipmentMethods.vue`: `ion-chip outline` with `ion-label` "UPS Ground (2830)" and `ion-icon closeCircleOutline` to remove, then `ion-label` > `p` naming the NetSuite field |
| Kind page: an unmapped value | The add button | `views/ShipmentMethods.vue`: `ion-button size="small" fill="outline"` with `addOutline` and "NetSuite ID" |
| Kind page: more than one mapping on a row, such as tax code and tax variance item | The extra columns of a mapping row | `views/ShipmentMethods.vue`: more `ion-label` or chip columns in the same `div.list-item`, with `--columns-desktop` set to the count |
| Kind page: a yes or no value | The variance checkbox | `views/InventoryVariances.vue`: `ion-checkbox` in a `div.ion-padding-end` column of the row |
| Kind page: the warning on a row | The mapping warning | `views/ShopifyOrderSyncConfigure.vue`: `ion-icon slot="start" :icon="alertCircleOutline" color="warning"` and `p class="mapping-warning"`, in the row's first `ion-item` |
| Kind page: a mapping that cannot be removed (service product items) | The Shopify name chip | `views/ShopifyShipmentMethods.vue`: `ion-chip outline class="ion-no-margin"` with only its `ion-label`, no close icon |
| Kind page: "Not checked" on a row | The id line of a mapping row | `views/ShipmentMethods.vue`: a `p` line in the row's first `ion-item`, with no warning icon |
| Pick modal: one NetSuite record | The NetSuite pick modal, a copy of the facility picker | `components/netsuite/SelectNetSuiteRecordModal.vue`: close button and `ion-title`; a second `ion-toolbar` with `ion-searchbar`; banner `ion-item class="context-banner"`; `ion-radio-group` of name and `p` id; `div.empty-state`; save `ion-fab` |
| Pick modal: an OMS carrier, product or other OMS record | The same pick modal, given OMS records | `components/netsuite/SelectNetSuiteRecordModal.vue` |
| Pick an OMS facility | The facility picker itself | `components/facility/SelectFacilityModal.vue` with `isFacilityLogin` true, so it offers one choice |
| Reason box: after a pick, a checkbox change or a remove | The rename alert | `views/FacilityDetails.vue`, `renameFacility`: `alertController.create` with a header, one text input with a placeholder, "Cancel" and "Save" |
| Type box: a free-text value and its reason | The edit name alert | `views/UserDetails.vue`, `editName`: `alertController.create` with two inputs, "Cancel" and the save button |
| Add a tracking number pattern | The create modal of Shopify shipment methods | `views/ShopifyShipmentMethods.vue`: header `ion-button` with `addOutline`, then `ion-modal` with `ion-input` and the carrier `ion-select interface="popover"` |
| Saving, removing, a refused save | The NetSuite mapping pages | `composables/useNetSuite.ts`: the loader (`presentLoader`, `dismissLoader`), the toast "NetSuite ID updated successfully", and the failure toast with the server's message |

How the parts work together:

1. The user taps a kind on the Mappings list. Its kind page opens.
2. The user taps "+ NetSuite ID" on an unmapped row, or the chip of a mapped row.
3. When the kind's NetSuite field is a list, the pick modal opens. It lists only active NetSuite
   records. The current mapping is selected. The banner names the OMS value, such as "Standard".
4. After the pick, the reason box opens. Save does nothing until a reason is typed.
5. When the field takes free text, the type box opens instead. It asks the value and the reason.
6. When NetSuite does not answer, the type box opens, as the Shipment methods page does today.
7. A remove, or a checkbox change, opens the reason box too. Cancel leaves the row as it was.
8. Save sends one mapping to the connector, which keeps it where the sync reads it (story step 5).
   The page reads the kind again. The row moves below the unmapped rows.
9. When the connector refuses the save, the failure toast shows its message, such as "Party X has
   no CARRIER role, so it is not a carrier."

#### The kinds on this page

The number is the row in mapping-kinds.md. The kind id is the connector's `kindId`. "Pick"
means the pick modal of NetSuite records. "Type" means the type box.

| # | Kind | Kind id | Rows | Mapping | How it is set |
|---|---|---|---|---|---|
| 1 | Shipping methods | `SHIP_METHOD` | Each OMS shipping method | NetSuite ship method | Pick. Today's Shipment methods page already has this layout and modal |
| 2 | Payment methods | `PAYMENT_METHOD` | Each OMS payment method type, with its company payment method | NetSuite payment method | Pick. The mapping is kept on the company payment method, where the Orders flow reads it |
| 3 | Line tags | `LINE_TAG_METHOD`, `LINE_TAG_SHOPIFY` | Each OMS shipping method, and one row "Fulfilled by Shopify" | The client's line tag | Type. No NetSuite list is read for tags |
| 4 | Return item statuses | `INVENTORY_STATUS` | Each return item status: available, returned, not returned | NetSuite inventory status | Pick |
| 5 | Damage locations | `DAMAGE_LOCATION` | Each return reason | NetSuite location | Pick |
| 6 | Shop selling facility | `SHOP_FACILITY` | Each Shopify shop | OMS facility | The facility picker, one choice |
| 7 | Prices include tax | `SHOP_TAX_INCLUSIVE` | Each Shopify shop, by its OMS `shopId` | Yes or no | Checkbox |
| 8 | Order sources | `ORDER_SOURCE` | Each sales channel | The client's order source field | Pick when the field is a custom list, else type. Today's Sales Channel page already has this layout |
| 9 | Carriers of NetSuite ship methods | `CARRIER_SHIP_METHOD` | Only the saved mappings. A ship method that a shipment carried but that has no carrier does not show | OMS carrier | The pick modal, listing OMS carriers. The create modal adds a ship method by its id. The save refuses a ship method that no shipment from NetSuite carried |
| 10 | Tracking number patterns | `CARRIER_TRACKING` | Each saved pattern | OMS carrier | The create modal adds a pattern. The chip's close icon removes it |
| 11, 12, 15 | Facilities | `FACILITY_TAX_CODE`, `TAX_VARIANCE_ITEM`, `NETSUITE_WAREHOUSE`, `FACILITY_LOCATION`, `FACILITY_DEPARTMENT`, `FACILITY_CUSTOMER` | Each physical OMS facility | Columns: tax code, tax variance item, ships in NetSuite, location, department, customer | Pick, pick, checkbox, pick, pick, type. Location, department and customer have no remove: a save changes the id. The department and the customer are kept in two places, one that orders read and one that returns read. The row shows the order value, and the warning "Orders and returns hold different ids. Saving one id sets both." only when both places hold a value and the values differ |
| 14 | Promotions | `PROMOTION` | Each OMS promotion, by its name and id | NetSuite discount item | Pick, from NetSuite's items |
| 14 | Tax rates | `TAX_RATE` | Each OMS tax rate, shown with its tax area, tax authority and percentage | NetSuite tax code | Pick |
| 14 | Tax authorities | `TAX_AUTHORITY` | Each OMS tax authority, by its tax area and party | NetSuite nexus | Type. The connector reads no NetSuite list of nexuses |
| 16 | Gift card items | `GIFT_CARD_ITEM` | Two rows: Shopify gift card, other gift card | NetSuite item | Pick |
| 17 | Service product items | `SERVICE_PRODUCT_ITEM` | The products the sync reads for a line that is not merchandise, listed below | NetSuite item | Pick. A mapping cannot be removed: the chip has no close icon |
| 19 | Tax codes | `TAX_CODE` | Two rows: with tax, without tax | NetSuite tax code | Pick |
| 20 | Default damage location | `DEFAULT_DAMAGE_LOC` | One row | NetSuite location | Pick |
| 21 | Price level | `PRICE_LEVEL` | One row | NetSuite price level | Pick |
| 22 | Sales order form | `SALES_ORDER_FORM` | One row | NetSuite form id | Type. No NetSuite list of forms is read |
| 23 | Return settings | `RETURN_SETTINGS` | One row per setting, 20 in all | Depends on the setting, below | See below |

Return settings rows, by what the setting holds:

- A NetSuite location, department or item: pick.
- The default return facility: the facility picker, one choice.
- The restock fee product: the type box. GraphQL `products` has no name search to pick from.
- Yes or no, such as "Store credit on memo": checkbox.
- Text, a NetSuite field id or a mapping tree's root node id: the type box.

Service product items, the rows of `SERVICE_PRODUCT_ITEM`. These are the products the connector's
save accepts, as its knowledge page lists them:

- `APPEASEMENT` and `GIFT_CARD`.
- The group credit and store credit products each store names (`NS_RTN_GRP_CRDT_PROD`,
  `NS_RTN_ST_CRDT_PROD`).
- The shipping charge and shipping discount products of each store shipment method.
- The restock fee product of the return settings (`RestockFeeProductId`).
- Each fee product: a product with a live `SHOPIFY_TAX_TITLE` identification.
- The product a mapping tree list node names. No GraphQL query reads these, so they do not show.

The Mappings list shows the kinds the connector has, except three:

- `STORE_RETURN_SETTING`: kept for each store, and its save needs a store. This page has no store
  choice.
- `SELLING_COMPANY`: the setup review (4.2) sets the subsidiary.
- `TAX_RATE_TYPE`: read only. An upgrade data file sets each tax type.

Row 18 (transfer statuses) of mapping-kinds.md is not a connector kind yet. It joins the list
when the connector adds it, with the layout above.

Mappings set on other pages:

- 13 subsidiary: the setup review (4.2). A facility's NetSuite location is also set there.
- 11 department: the Facilities group sets it, with kind `FACILITY_DEPARTMENT`. One save writes the
  facility's `DEFAULT_DEPARTMENT` link, which orders read, and its `ORDR_ORGN_DPT` identification,
  which returns and order lines read. The Departments page is gone.
- 11 store customer: the Facilities group, with kind `FACILITY_CUSTOMER`, and the Orders setup,
  through `PUT netsuite/ordersSetup/locationCustomers`.
- 24 Store return settings: each store has its own. This page has no store choice.

The warning (step 7) shows only on a mapping to a NetSuite record. A typed value, an OMS facility,
an OMS carrier and a yes or no have no NetSuite record to check.

#### Layout

The Mappings list:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Mappings                                                      │
├──────────────────────────────────────────────────────────────────┤
│ Mappings                                                         │
│ ✓ Shipping methods                                 [Ready]    ›  │
│   15 of 15 mapped                                                │
│ ! Line tags                                        [Missing]  ›  │
│   2 of 16 not mapped                                             │
│ ! Damage locations                                 [Missing]  ›  │
│   3 of 23 not mapped                                             │
│ ! Order sources                                    [Missing]  ›  │
│   4 of 4 not mapped                                              │
│ ✓ Tax codes                                        [Ready]    ›  │
│   2 of 2 mapped                                                  │
└──────────────────────────────────────────────────────────────────┘
```

- One card. Each row is one kind, in the connector's order for kinds.
- "Missing" shows when a value has no mapping.
- The list counts from the OMS rows only. The inactive or gone warning needs NetSuite's list, so
  it shows on the kind page.

A kind page, Shipping methods:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Shipping methods                                              │
├──────────────────────────────────────────────────────────────────┤
│ Map shipping methods to NetSuite                                 │
│   The ship method on each sales order.                           │
│ Mapped                                                  13 / 15  │
│ [Search shipping methods                                      ]  │
│                                                                  │
│ Next day                               [+ NetSuite ID]           │
│ NEXT_DAY                                                         │
│ Two day                                [+ NetSuite ID]           │
│ SECOND_DAY                                                       │
│ ! Ground                               (UPS Ground (2830)    x)  │
│   GROUND                               NetSuite ship method      │
│   NetSuite ship method 2830 is inactive                          │
│ Standard                               (USPS Priority (2)    x)  │
│ STANDARD                               NetSuite ship method      │
└──────────────────────────────────────────────────────────────────┘
```

- Unmapped rows come first, then the rest, each by name.
- A chip shows the NetSuite name and id. Its "x" removes the mapping, after the reason.

The pick modal, opened from the "Next day" row, then the reason box:

```
┌──────────────────────────────────────────────────────────────────┐
│ x  Select NetSuite shipment method                               │
│ [Search NetSuite shipment methods                             ]  │
├──────────────────────────────────────────────────────────────────┤
│ Shipment method                                                  │
│ Next day                                                         │
│                                                                  │
│ ( ) 2 Day (16637)                                                │
│ ( ) Overnight (16640)                                            │
│ ( ) USPS Priority (2)                                            │
│                                                        [ save ]  │
└──────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────┐
│ Reason for this change                                           │
│ [New carrier contract                                         ]  │
│                                              [Cancel]  [Save]    │
└──────────────────────────────────────────────────────────────────┘
```

- Only active NetSuite records are listed. Inactive ones are not offered.
- One choice. The save button keeps it and opens the reason box.

#### The data each part needs

Reads of OMS data are GraphQL queries to `/graphql`, as `composables/useDocumentTemplates.ts`
sends them. Reads of NetSuite's lists are the connector's REST paths. Every save is the connector's.

| Part | Reads | Saves |
|---|---|---|
| Mappings list | `netSuiteMappingKinds(sortKey: SEQUENCE_NUM)`: `kindId`, `description`, `integrationTypeId`, and `keys` for a kind of fixed keys. Then each kind's rows, as below | None |
| Shipping methods, line tags | `shipmentMethodTypes`, and `integrationTypeMappings` of the kind's `integrationTypeId` | `PUT netsuite/mappings` |
| Damage locations | `returnReasons`, and `integrationTypeMappings` | `PUT netsuite/mappings` |
| Order sources | `enumerations` of type `ORDER_SALES_CHANNEL`, and `integrationTypeMappings` | `PUT netsuite/mappings` |
| Return item statuses | `statusItems` of type `INV_SERIALIZED_STTS`, and `integrationTypeMappings` | `PUT netsuite/mappings` |
| Kinds of fixed keys: "Fulfilled by Shopify", gift card items, tax codes, default damage location, price level, sales order form, return settings | The kind's `keys` (`valueKey`, `description`), and `integrationTypeMappings` | `PUT netsuite/mappings` |
| Shop selling facility | `shopifyShops` (`shopifyShopId`, `name`), and `integrationTypeMappings` | `PUT netsuite/mappings`, with the shop's `shopifyShopId` as `omsValueId` |
| Prices include tax | `shopifyShops` (`shopId`, `name`) with `settings`; the mapping is the `SHPFY_TAX_INCLUSIVE` setting | `PUT netsuite/mappings`, with the shop's OMS `shopId` as `omsValueId`. Not the `shopifyShopId` the shop selling facility sends |
| Carriers of ship methods, tracking patterns | `integrationTypeMappings` of the kind's type; carriers from `parties` with role `CARRIER`. No GraphQL query lists the ship methods seen on shipments, so a ship method with no carrier does not show | `PUT netsuite/mappings`. A new pattern or ship method is a save of a new value. A ship method no shipment carried is refused |
| Facilities | `facilities` with `facilityType { facilityTypeId parentTypeId }`, kept by page utility 8; `facilityIdentifications` of the two tax types, `ORDR_ORGN_DPT` and `FAC_BLKT_CUST`; `facilityParties` of roles `DEFAULT_DEPARTMENT` and `DEFAULT_B2C_CUSTOMER`, with `party.externalId`, kept when live; the location is the facility's `externalId`; `facilityGroupMembers` of group `NETSUITE_FULFILLMENT` | `PUT netsuite/mappings` |
| Promotions | `productPromos` (`productPromoId`, `promoName`, `externalId`). The mapping is the promotion's `externalId` | `PUT netsuite/mappings`, with the `productPromoId` as `omsValueId` |
| Tax rates | `taxAuthorityRateProducts` (`taxAuthorityRateSeqId`, `taxAuthGeoId`, `taxAuthPartyId`, `taxPercentage`, `externalId`). The mapping is the rate's `externalId` | `PUT netsuite/mappings`, with the `taxAuthorityRateSeqId` as `omsValueId` |
| Tax authorities | `taxAuthorities` (`taxAuthGeoId`, `taxAuthPartyId`, `externalId`). The mapping is the authority's `externalId` | `PUT netsuite/mappings`, with `taxAuthGeoId::taxAuthPartyId` as `omsValueId`, such as `USA_CA::CA_BOE` |
| Service product items | The product ids, from: `productStoreSettings` of the two credit setting types; `productStoreShipmentMeths` (`shippingChargeProductId`, `shippingDiscountProductId`); `integrationTypeMappings` of `NS_RETURN_CONFIG`, key `RestockFeeProductId`; `goodIdentifications` of type `SHOPIFY_TAX_TITLE`. Then `products` by those ids, and `APPEASEMENT` and `GIFT_CARD`, for the names. The mapping: `goodIdentifications` of type `NETSUITE_PRODUCT_ID` | `PUT netsuite/mappings`, with the `productId` as `omsValueId`. The save refuses a remove |
| Payment methods | `paymentMethodTypes` (`paymentMethodTypeId`, `description`), and `companyPaymentMethods` (`paymentMethodTypeId`, `externalId`). The mapping is the company payment method's `externalId` | `PUT netsuite/mappings`, with the `paymentMethodTypeId` as `omsValueId`. The first save for a type with no company payment method creates it |
| Pick modal, NetSuite records | REST `netsuite/shipMethods`, `paymentMethods`, `inventoryStatuses`, `items`, `taxCodes`, `priceLevels`, `departments`, `locations`, and `customListValues` with the client's list id. Each row gives id, name and whether it is inactive | None |
| Pick modal, OMS records | Carriers: `parties` with role `CARRIER` | None |

The save takes `kindId`, `omsValueId`, `mappingValue` and `changeReason`. A save with no
`mappingValue` removes the mapping. The connector refuses a save with no reason, and keeps each
change with the old value, the new value, who, when and the reason.

Page utilities. The page works these out from the rows it read. No connector read does them:

1. Unmapped first: a value whose id is no mapping row's `mappingKey` comes first. Then by name.
   An empty mapping counts as not mapped: an empty `mappingValue`, `externalId` or `idValue`.
2. The count and "Ready" or "Missing": counted from the same rows.
3. Inactive: the mapping's id is in NetSuite's list, marked inactive.
4. Gone: the mapping's id is not in NetSuite's list at all. Items are the exception. NetSuite's
   item list reads only six item types, not inventory items, assemblies or kits. So an item id
   missing from it is "Not checked: not an item of these types; check it in NetSuite", never
   "gone". This covers gift card items, service product items, promotions, the tax variance item
   and the item settings of the return settings.
5. Live rows: a facility identification or group member counts when its `thruDate` is empty or in
   the future. A product's `NETSUITE_PRODUCT_ID` or `SHOPIFY_TAX_TITLE` identification counts when
   its `fromDate` is not in the future and its `thruDate` is empty or in the future.
6. Rows of other kinds: a mapping row whose key is not one of this kind's values is left out. Example:
   "Fulfilled by Shopify" shares its type with the shipping method line tags.
7. Two mapping rows with one key: the row shows the warning "Two mappings hold this value". The
   connector refuses a save of that value until one is removed. This page does not remove it.
8. Physical facilities: the Facilities kind lists a facility only when its `facilityTypeId` and
   its type's `parentTypeId` are both other than `VIRTUAL_FACILITY`. This is the test of the
   connector's `NetSuitePhysicalFacilityView`. The save refuses any other facility.

#### Left for the product owner

- No existing pattern: marking a value that has no mapping on purpose. Example: a payment type paid
  on the order as a line has no NetSuite payment method on purpose (story rules). Today such a row
  stays unmapped and counts as "Missing".
- Where kind 24, Store return settings, is set, since this page has no store choice.
- Where the page finds the client's custom list id for order sources.
- A GraphQL read of the products mapping tree list nodes name. With it, those service products
  show on the service product items page.
- A GraphQL list of the ship methods seen on shipments. With it, kind 9 lists every ship method a
  shipment carried, unmapped first, with names from `netsuite/shipMethods`.

### 4.7 Failed to sync

One per flow, for the chosen store.

Opened by the Customer Success Manager, every day.

| Question, in order | Where the page answers it |
|---|---|
| Which records failed to sync? | A list: the record, such as an order id, when it was sent, and the error |
| What do I do about each one? | "Send again" after the data is fixed, or "Resolve" with a note when no resend is needed |
| Is anything pending sync for too long? | Filters for the other three counts on the flow page: "Stuck", "Pending sync more than one day" and "Not picked" |

## 5. What the server must add

1. A REST endpoint that saves the NetSuite login and tests the connection. Today this exists only
   in the Moqui admin screen.
2. One counts call per step, for one store: on or off, last run, and the four counts: failed to sync, stuck, pending
   sync more than one day, and not picked. Sales order is the first; see 5.1.
3. NetSuite lists for the Mapping page's pick modal, read through SuiteQL.
4. A list of records that failed to sync, per flow and store, with send again and resolve.
5. Save a flow's go-live date for a store with a reason, keeping each earlier date. For Orders it writes the date
   into both rule groups, order rules and payment rules, as one change.
6. Save a store's choice of optional steps, and create the store's jobs for them, paused.
7. Switch a store's jobs on or off, in the order the page sends them, and record who did it and which setup items
   were missing. A job shared by all stores starts once and stops only when no store uses it.
8. Read the client's NetSuite subsidiaries, locations, departments and Global Inventory
   Relationship records, each as a plain NetSuite list. Each list is one fixed SuiteQL query, not a
   free query. The review (4.2) reads the OMS side through GraphQL.
9. One check for each record type that says what saving it would change, with the reasons. The
   review (4.2) shows it before saving, and the save runs the same check. "Matches" and "Differs"
   are page utilities. See hotwax/mantle-netsuite-connector#925.
10. One save for each record, with a reason: a subsidiary's organization, a department's
    organization, and a location's NetSuite id and owner. Record who saved it, when, and why.

Where the subsidiary id lives: on the company's organization, as its NetSuite id. This is ruled.
The product store's own external id stays only for the old order feed and the transfer order
file. Those two still read it. This is a known gap.

### 5.1 Sales order counts

The first counts call. The other steps follow the same pattern, one at a time.

Example: the Sales order row asks for store US. The answer is: on, last run 10:30, failed to sync
3, stuck 0, pending sync more than one day 12, not picked 2.

How the server answers:

1. It finds the store's sales order job: the job for `create#NetSuiteSalesOrderBatch` whose
   `productStoreId` setting is the store. The job's settings name its rule group and its due view.
   A client may name its own due view.
2. It counts orders, not rows. A due view can hold more than one row for one order, such as one
   per ship group.
3. Each count:

| Count | Orders counted |
|---|---|
| Failed to sync | The sync record holds an error and no NetSuite order id |
| Stuck | The sync record has no NetSuite order id and no error, and its batch was sent over one day ago |
| Pending sync more than one day | In the due view for the store, picked by the store's rules, and placed over one day ago |
| Not picked | In the due view for the store, placed after the go-live date, and picked by no rule |

4. The go-live date is the earliest order date in the store's active rules. When a rule has no
   date, "Not picked" is left empty.
5. "On" means the job is not paused and is inside its from and thru dates. "Last run" is the job's
   newest run.

What is built:

- In oms: one service that turns a rule group into one condition, the rules joined by "or".
  `find#IdsByRuleGroup` and the counts both use it, so the jobs and the page read rules the same
  way.
- In mantle-netsuite-connector:
  - A view that joins the sales order sync record (`NetSuiteSalesOrderDetail`) to its order, for
    the store, and to its batch message, for the date the batch was sent.
  - A view that joins a job to its settings, to find the store's job.
  - A read-only service and a REST call for the counts, such as
    `GET netsuite/salesOrders/counts?productStoreId=STORE`.

The call reads only. It claims, writes and sends nothing.

The design was reviewed by the Moqui architect on 24 Nov 2026. How fast the counts run on
production data is not tested yet.
