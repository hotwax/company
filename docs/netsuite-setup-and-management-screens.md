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

- Set up: the OMS has the subsidiary's organization.
- Not set up: NetSuite has the subsidiary. The OMS has no organization for it yet.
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
first review comes before any flow is switched on. A later review shows only what changed in
NetSuite.

How the review works:

1. Company reads four lists from NetSuite: subsidiaries, locations, departments and Global
   Inventory Relationship records. A Global Inventory Relationship record says which company may
   ship from, or take returns at, another company's locations.
2. Company proposes the OMS setup, and compares it with what the OMS has now.
3. The Customer Success Manager makes the choices NetSuite cannot make.
4. Company warns about anything that looks wrong.
5. The Customer Success Manager saves. Company records it in one step, with who saved it and when.

| Question, in order | Where the page answers it |
|---|---|
| What does NetSuite have? | Four sections: Subsidiaries, Locations, Departments and Location sharing. Each row is one NetSuite record, with its name and id |
| What does the OMS have now? | Each row shows the OMS record beside it, such as a location's owner |
| What will change? | Each row's status: Matches, New or Differs |
| Which OMS location is this NetSuite location? | A "Pick OMS location" choice, on a row where no OMS location has its NetSuite id |
| Which subsidiaries does the client use? | A "Use" box on each subsidiary row. An accounting-only subsidiary shows "Skipped" instead |
| Which companies share locations? | The Location sharing section. Its rows are for review only |
| What looks wrong? | A warning under the row |
| How do I keep my choices? | A "Save" button. The top line then shows who saved and when |
| What changed since the last save? | A "Changes since last review" filter. It shows only what changed in NetSuite, such as a new store |

The statuses:

- Matches: the OMS has what NetSuite says.
- New: NetSuite has the record. The OMS does not have it yet.
- Differs: the OMS has the record with another value. Example: the OMS says US (1) owns the New
  York store. NetSuite says US stores (2) owns it. The Customer Success Manager picks "Use
  NetSuite".

What each section shows. A role says what an organization is. Internal Organization means one of
the client's own.

| Section | From NetSuite | In the OMS now | What Company proposes | The choice |
|---|---|---|---|---|
| Subsidiaries | Name, id, parent, active or not | The organization with that subsidiary id, and its parent | An organization with the roles Internal Organization and Subsidiary, placed in the company tree. A company with companies under it also has the role Parent Organization. An accounting-only subsidiary is marked "Skipped" | Which subsidiaries the client uses |
| Locations | Name, id, subsidiary, active or not | The OMS location with that NetSuite id, and its owner | The owner is the organization of the location's subsidiary | Which OMS location it is, when none has its id |
| Departments | Name, id, subsidiary, active or not | The organization with that department id | An organization with the roles Internal Organization and Department, under its company | None |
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
│ ←  Review setup                                          [Save]  │
├──────────────────────────────────────────────────────────────────┤
│ Last saved by Priya, 24 Nov 2026    [Changes since last review]  │
│                                                                  │
│ Subsidiaries   [Locations]   Departments   Location sharing      │
│                                                                  │
│ NetSuite location        OMS now                Status           │
│ Newark warehouse (7)     Newark warehouse       Matches          │
│   owner US (1)           owner US (1)                            │
│ New York store (22)      New York store         Differs          │
│   owner US stores (2)    owner US (1)           [Use NetSuite]   │
│ Toronto store (21)       [Pick OMS location]    New              │
│   owner Canada (13)                                              │
│ Boston store (9)         Boston store           Matches          │
│   owner US stores (2)    owner US stores (2)                     │
│   ! NetSuite location 9 is inactive                              │
└──────────────────────────────────────────────────────────────────┘
```

- The four sections are tabs. The sketch shows Locations.
- Each row shows NetSuite on the left, the OMS now in the middle, and the status on the right.
- A warning sits under its row, marked "!".
- "Save" records every confirmed row in one step.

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
   values have no match. Link: Mapping page (4.6).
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
│   NetSuite id, 1 payment method has no match.                    │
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

The page matches each OMS value to the client's NetSuite record. Example: the shipping method
"Standard" is NetSuite ship method "UPS Ground (2830)". The sync puts 2830 on each order shipped
"Standard".

The story is
[Matching OMS values to NetSuite](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/netsuite-mappings/matching-values.md).
This page does its steps 3, 4, 5 and 7. The kinds it covers are in
[matched-value-kinds.md](https://github.com/hotwax/mantle-netsuite-connector/blob/main/docs/netsuite-mappings/matched-value-kinds.md).

Opened by the Customer Success Manager: the HotWax Customer Success Manager, or the client's power
user. The client's NetSuite Admin tells them which NetSuite record each value means. The user
reaches the page from "Mappings" in the Configuration section of the NetSuite home (4.1), and from
the "Mappings" setup item of a flow page (4.5).

One OMS value has one match for the whole client. Every store uses it. So the page has no store
choice.

The page has two levels:

1. The Mappings list: one row per kind of matched value, such as Shipping methods.
2. The kind page: one row per OMS value of that kind, such as each shipping method.

| Question, in order | Where the page answers it |
|---|---|
| Which kinds still need matches? | The Mappings list. Each kind shows "Missing" or "Ready", and a line such as "3 of 15 not matched" |
| Which OMS values of this kind have no match? | The kind page lists every OMS value from the OMS master data. Unmatched values come first |
| How many are matched? | A count at the top of the kind page, such as "12 / 15" |
| What is each value matched to? | A chip on the row with the NetSuite name and id, such as "UPS Ground (2830)" |
| How do I match a value? | Tap "+ NetSuite ID" or the chip. A modal lists NetSuite's active records of that kind. Search, pick one, save |
| What if the NetSuite field takes free text? | The same tap opens a box to type the value |
| Is a saved match still valid? | A warning on the row when its NetSuite record is inactive or gone |
| How do I remove a match? | The close icon on the chip |

#### The parts, and the markup each one copies

Every part copies a page that exists in the Company app today. File paths are under `src/`.

| Part | Copies | File and element |
|---|---|---|
| Mappings list: header | The NetSuite mapping pages | `views/ShipmentMethods.vue`: `ion-header` > `ion-toolbar` with `ion-back-button default-href="/netsuite"` and `ion-title` |
| Mappings list: one card per section, such as "Orders and fulfillment" | The "Order mapping readiness" card | `views/ShopifyOrderSyncConfigure.vue`: `ion-card` > `ion-card-header` > `ion-card-title`, then `ion-list lines="full"` |
| Mappings list: one row per kind | A row of the same card | `views/ShopifyOrderSyncConfigure.vue`: `ion-item button detail`, `ion-icon slot="start"` (`checkmarkCircleOutline` success or `alertCircleOutline` warning), `ion-label` with a `p` line, `ion-badge slot="end"` "Ready" or "Missing" |
| Kind page: header | The NetSuite mapping pages | `views/ShipmentMethods.vue`: `ion-back-button` and `ion-title`. The back button goes to the Mappings list |
| Kind page: what the kind is for | The intro of the mapping pages | `views/ShipmentMethods.vue`: `div.header` > `ion-item lines="none"` with `shieldCheckmarkOutline` and `ion-label` with a `p` line |
| Kind page: the count | The "Mapped variants" line | `components/ShopifyProductMappingsModal.vue`: `ion-item` > `ion-label` and `ion-note slot="end"` "12 / 15" |
| Kind page: search | The Carriers page | `views/Carriers.vue`: `ion-searchbar` at the top of `ion-content` |
| Kind page: loading | The mapping pages | `views/ShipmentMethods.vue`: `div.list-item` rows with `ion-skeleton-text animated` |
| Kind page: the OMS list fails to load | The Carriers page | `views/Carriers.vue`: `ion-item color="danger"` with the message and a "Retry" `ion-button` |
| Kind page: one row per OMS value | The mapping rows | `views/ShipmentMethods.vue`: `div.list-item` > `ion-item lines="none"` with the value's name and a `p` with its id |
| Kind page: a matched value | The NetSuite ID chip | `views/ShipmentMethods.vue`: `ion-chip outline` with `ion-label` "UPS Ground (2830)" and `ion-icon closeCircleOutline` to remove, then `ion-label` > `p` naming the NetSuite field |
| Kind page: an unmatched value | The add button | `views/ShipmentMethods.vue`: `ion-button size="small" fill="outline"` with `addOutline` and "NetSuite ID" |
| Kind page: more than one match on a row, such as From and To | The extra columns of a mapping row | `views/ShipmentMethods.vue`: more `ion-label` or chip columns in the same `div.list-item`, with `--columns-desktop` set to the count |
| Kind page: a kind with sub-lists | The carrier segment | `views/ShopifyShipmentMethods.vue`: `ion-segment scrollable` with one `ion-segment-button` per sub-list |
| Kind page: a yes or no value | The variance checkbox | `views/InventoryVariances.vue`: `ion-checkbox` in a `div.ion-padding-end` column of the row |
| Kind page: the warning on a row | The mapping warning | `views/ShopifyOrderSyncConfigure.vue`: `ion-icon slot="start" :icon="alertCircleOutline" color="warning"` and `p class="mapping-warning"`, in the row's first `ion-item` |
| Pick modal: one NetSuite record | The facility picker, in one-choice mode | `components/facility/SelectFacilityModal.vue`: close button and `ion-title`; a second `ion-toolbar` with `ion-searchbar`; `ion-list` > `ion-radio-group` > `ion-item` > `ion-radio` with name and a `p` id; `div.empty-state`; save `ion-fab` |
| Pick modal: which value is being matched | The facility picker's banner | `components/facility/SelectFacilityModal.vue`: `ion-item class="context-banner"` with `bannerTitle` and `bannerMessage` |
| Type box: a free-text NetSuite field | The NetSuite ID alert | `composables/useNetSuite.ts`, `editNetSuiteId`: `alertController.create` with header "Add NetSuite ID", one input, "Cancel" and "Apply" |
| Pick an OMS facility | The facility picker itself | `components/facility/SelectFacilityModal.vue` with `isFacilityLogin` true, so it offers one choice |
| Add a tracking number pattern | The create modal of Shopify shipment methods | `views/ShopifyShipmentMethods.vue`: header `ion-button` with `addOutline`, then `ion-modal` with `ion-input` and the carrier `ion-select interface="popover"` |
| Saving and removing | The NetSuite mapping pages | `composables/useNetSuite.ts`: the loader (`presentLoader`, `dismissLoader`) and the toast "NetSuite ID updated successfully" |

How the parts work together:

1. The user taps a kind on the Mappings list. Its kind page opens.
2. The user taps "+ NetSuite ID" on an unmatched row, or the chip of a matched row.
3. When the kind's NetSuite field is a list, the pick modal opens. It lists only active NetSuite
   records. The current match is selected. The banner names the OMS value, such as "Standard".
4. When the field takes free text, the type box opens instead.
5. When NetSuite does not answer, the type box opens, as the page does today (hotwax/company#562).
6. Save keeps the match where the sync reads it (story step 5). The row moves below the unmatched
   rows.

#### The kinds on this page

The number is the row in matched-value-kinds.md. "Pick" means the pick modal of NetSuite records.
"Type" means the type box.

| # | Kind | Rows | Match | How it is set |
|---|---|---|---|---|
| 1 | Shipping methods | Each OMS shipping method | NetSuite ship method | Pick. Today's Shipment methods page already has this layout |
| 2 | Payment methods | Each OMS payment method type, with its company payment method | NetSuite payment method | Pick. The pick saves on the company payment method, where the Orders flow reads it. Today's Payment methods page has the layout but saves elsewhere |
| 3 | Line tags | Each OMS shipping method, and one row "Fulfilled by Shopify" | The client's line tag field | Pick when the field is a list, else type |
| 4 | Return item statuses | Each return item status, such as good or damaged | NetSuite inventory status | Pick |
| 5 | Damage locations | Each return reason | NetSuite location | Pick |
| 6 | Shop selling facility | Each Shopify shop | OMS facility | The facility picker, one choice |
| 7 | Prices include tax | Each Shopify shop | Yes or no | Checkbox |
| 8 | Order sources | Each sales channel | The client's order source field | Pick when the field is a list, else type. Today's Sales Channel page already has this layout |
| 9 | Carriers of NetSuite ship methods | Each active NetSuite ship method. Its key is NetSuite's, so the rows come from NetSuite | OMS carrier | The pick modal, listing OMS carriers |
| 10 | Tracking number patterns | Each saved pattern | OMS carrier | The create modal adds a pattern. The chip's close icon removes it |
| 11, 12 | Facilities | Each OMS facility | Four columns: department, store customer, tax code, tax variance item | Pick. Today's Departments page already has this layout. The NetSuite location is set in the setup review (4.2) |
| 14 | Discounts and tax | Four segments: promotions, tax rates, tax authorities, tax rate types | Discount item, tax code, nexus, tax type | Pick |
| 15 | Ships in NetSuite | One row on the Mappings list | Not a NetSuite id | The row opens the existing facility group page (`views/FacilityGroupDetail.vue`) for the group |
| 16 | Gift card and store credit items | Each payment method that spends a gift card or store credit | NetSuite item | Pick |
| 17 | Service product items | Each OMS service product, such as the shipping charge or restock fee | NetSuite item | Pick |
| 18 | Transfer statuses | Each status pair a transfer job names | Two columns: From and To NetSuite inventory status | Pick |
| 19 to 22 | Client settings | One row per setting: tax code with tax, tax code without tax, any other tax code the client's trees name, default damage location, price level, sales order form | NetSuite tax code, location, price level, form | Pick |
| 23 | Return settings | One row per setting | Depends on the setting, below | See below |

Return settings rows, by what the setting holds:

- A NetSuite location, department or item: pick.
- The default return facility: the facility picker, one choice.
- The restock fee product: the pick modal, listing OMS service products.
- A mapping tree, such as the RMA tree: the pick modal, listing the client's mapping trees.
- Yes or no, such as "Store credit on memo": checkbox.
- Text, such as the group credit line text: the type box.

Kinds that are not on this page:

- 11 NetSuite location and 13 subsidiary: the setup review (4.2) sets them.
- 24 Store return settings: each store has its own. This page has no store choice.

The warning (step 7) shows only on a match to a NetSuite record. A typed value, an OMS facility,
an OMS carrier and a yes or no have no NetSuite record to check.

#### Layout

The Mappings list:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Mappings                                                      │
├──────────────────────────────────────────────────────────────────┤
│ Orders and fulfillment                                           │
│ ✓ Shipping methods                                 [Ready]    ›  │
│   15 of 15 matched                                               │
│ ! Payment methods                                  [Missing]  ›  │
│   2 of 9 not matched · 1 inactive                                │
│ ! Order sources                                    [Missing]  ›  │
│   4 of 4 not matched                                             │
│                                                                  │
│ Returns                                                          │
│ ! Damage locations                                 [Missing]  ›  │
│   3 of 23 not matched                                            │
│ ✓ Return settings                                  [Ready]    ›  │
└──────────────────────────────────────────────────────────────────┘
```

- Each section is one card. Each row is one kind.
- "Missing" shows when a value has no match, or a match is inactive or gone.

A kind page, Payment methods:

```
┌──────────────────────────────────────────────────────────────────┐
│ ←  Payment methods                                               │
├──────────────────────────────────────────────────────────────────┤
│ Match payment methods to NetSuite                                │
│   The method on each customer deposit and refund.                │
│ Matched                                                  7 / 9   │
│ [Search payment methods                                       ]  │
│                                                                  │
│ Exchange credit                        [+ NetSuite ID]           │
│ EXCHANGE_CREDIT                                                  │
│ Store credit                           [+ NetSuite ID]           │
│ STORE_CREDIT                                                     │
│ ! Gift card                            (Gift Card (31)       x)  │
│   GIFT_CARD                            NetSuite payment method   │
│   NetSuite payment method 31 is inactive                         │
│ Shopify Payments                       (Shopify Payments (20) x) │
│ SHOPIFY_PAYMENTS                       NetSuite payment method   │
└──────────────────────────────────────────────────────────────────┘
```

- Unmatched rows come first, then the rest, each by name.
- A chip shows the NetSuite name and id. Its "x" removes the match.

The pick modal, opened from the "Exchange credit" row:

```
┌──────────────────────────────────────────────────────────────────┐
│ x  Select NetSuite payment method                                │
│ [Search NetSuite payment methods                              ]  │
├──────────────────────────────────────────────────────────────────┤
│ Exchange credit                                                  │
│ Pick the NetSuite payment method for this payment method.        │
│                                                                  │
│ ( ) Cash (1)                                                     │
│ ( ) Shopify Payments (20)                                        │
│ ( ) Store Credit (24)                                            │
│                                                        [ save ]  │
└──────────────────────────────────────────────────────────────────┘
```

- Only active NetSuite records are listed. Inactive ones are not offered.
- One choice. The save button keeps it and closes the modal.

#### The data each part needs

The page reads and saves through the connector endpoints designed in
hotwax/mantle-netsuite-connector#891.

| Part | Data |
|---|---|
| Mappings list | For each kind: its name, its section, how many OMS values it has, how many have no match, and how many point to an inactive or gone NetSuite record |
| Kind page | The kind's name and what it is for. How each column is set: pick from NetSuite, type, pick an OMS record, or yes or no. The name of the NetSuite field, for the caption under the chip |
| Kind page rows | Each OMS value from the OMS master data, by name and id, unmatched first. For each column: the saved value, its NetSuite name, and whether NetSuite has it active, inactive or not at all |
| Pick modal | NetSuite's active records of that kind, by name and id, read live from NetSuite |
| Save | The kind, the OMS value, the column, and the picked id, typed text, OMS id, or yes or no. The server keeps it where the sync reads it |
| Remove | The kind, the OMS value and the column |
| Tracking number pattern | The pattern and the OMS carrier |

#### Left for the product owner

- No existing pattern: marking a value that has no match on purpose. Example: a payment type paid
  on the order as a line has no NetSuite payment method on purpose (story rules). Today such a row
  stays unmatched and counts as "Missing".
- A payment type with no company payment method has nowhere to save its match, and no page or tool
  makes one today.
- Where kind 24, Store return settings, is set, since this page has no store choice.
- Where the reason is asked when a match changes after go-live (story step 13). This outline does
  not cover step 13.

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
   Relationship records. Each list is one fixed SuiteQL query, not a free query.
9. Compare what NetSuite has with what the OMS has. Return each row's status and warnings for the
   review (4.2).
10. Save the confirmed setup in one step: the organizations, their roles, the company tree, the
    department organizations and each location's owner. Record who saved it and when.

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
