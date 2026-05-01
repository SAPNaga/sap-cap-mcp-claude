namespace com.acme.support;

using { cuid, managed, sap.common.CodeList, Country, Currency } from '@sap/cds/common';

// ============================================================================
// CODE LISTS (lookup tables)
// ============================================================================

entity CustomerTier : CodeList {
  key code : String(20);
}

entity OrderStatus : CodeList {
  key code : String(20);
}

entity TicketCategory : CodeList {
  key code : String(20);
}

entity TicketPriority : CodeList {
  key code : String(20);
}

entity TicketStatus : CodeList {
  key code : String(20);
}

// ============================================================================
// MASTER DATA — Customers
// ============================================================================

entity Customers : cuid, managed {
  name        : String(200) not null;
  email       : String(120);
  phone       : String(40);
  tier        : Association to CustomerTier;
  country     : Country;
  totalSpent  : Decimal(15, 2) default 0;
  joinedOn    : Date;
}

// ============================================================================
// MASTER DATA — Products
// ============================================================================

entity Products : cuid, managed {
  sku         : String(40) @assert.unique;
  name        : String(200) not null;
  description : String(1000);
  price       : Decimal(15, 2);
  currency    : Currency;
  active      : Boolean default true;
}

// ============================================================================
// TRANSACTIONAL DATA — Orders + OrderItems
// ============================================================================

entity Orders : cuid, managed {
  orderNumber : String(20) @assert.unique;
  customer    : Association to Customers;
  status      : Association to OrderStatus;
  orderDate   : DateTime;
  totalAmount : Decimal(15, 2);
  currency    : Currency;
  items       : Composition of many OrderItems on items.order = $self;
}

entity OrderItems : cuid {
  order      : Association to Orders;
  product    : Association to Products;
  quantity   : Integer;
  unitPrice  : Decimal(15, 2);
  lineTotal  : Decimal(15, 2);
}

// ============================================================================
// SUPPORT TICKETS
// ============================================================================

entity SupportTickets : cuid, managed {
  ticketNumber : String(20) @assert.unique;
  customer     : Association to Customers not null;
  order        : Association to Orders;                 // optional
  subject      : String(200) not null;
  description  : LargeString;
  category     : Association to TicketCategory;
  priority     : Association to TicketPriority;
  status       : Association to TicketStatus;
  assignedTo   : String(120);
  resolution   : LargeString;
  resolvedAt   : DateTime;
  aiSuggested  : Boolean default false;
  aiSummary    : LargeString;
  comments     : Composition of many TicketComments on comments.ticket = $self;
}

entity TicketComments : cuid, managed {
  ticket     : Association to SupportTickets;
  authorType : String(20);   // CUSTOMER | AGENT | AI
  authorName : String(120);
  message    : LargeString;
}

// ============================================================================
// AI AUDIT LOG
// ============================================================================

entity AiInteractions : cuid, managed {
  sessionId      : String(80);
  userId         : String(120);
  toolName       : String(80);
  inputContext   : LargeString;
  outputResponse : LargeString;
  tokensUsed     : Integer;
  modelUsed      : String(80);
  durationMs     : Integer;
  success        : Boolean;
  errorMessage   : LargeString;
}