using { com.acme.support as db } from '../db/schema';

@path: '/support'
service SupportService {

  // ============================================================================
  // CUSTOMERS — read-only (master data, managed elsewhere)
  // ============================================================================
  @readonly
  entity Customers as projection on db.Customers;

  // ============================================================================
  // PRODUCTS — read-only (master data)
  // ============================================================================
  @readonly
  entity Products as projection on db.Products;

  // ============================================================================
  // ORDERS — read-only (system of record is upstream ERP)
  // ============================================================================
  @readonly
  entity Orders as projection on db.Orders;

  @readonly
  entity OrderItems as projection on db.OrderItems;

  // ============================================================================
  // TICKETS — read-write with bound actions (the AI calls these)
  // ============================================================================
  entity Tickets as projection on db.SupportTickets actions {

    action addComment(
      message    : String,
      authorName : String,
      authorType : String  // CUSTOMER | AGENT | AI
    ) returns TicketComments;

    action updateStatus(
      newStatus : String,
      note      : String
    ) returns Tickets;

    action escalate(
      reason : String
    ) returns Tickets;

    // HUMAN-ONLY. Renamed from `resolve` because that name collides with a
    // built-in method on the ApplicationService base class (CAP warns about
    // this on startup). @restrict enforces "AI cannot close tickets" at the
    // framework level — not just via prompt. Once you wire up XSUAA, only
    // users with the SupportAgent role can hit this endpoint.
    @restrict: [{ grant: '*', to: 'SupportAgent' }]
    action resolveTicket(
      resolutionText : String
    ) returns Tickets;
  }

  entity TicketComments as projection on db.TicketComments;

  // ============================================================================
  // CODE LISTS — read-only (for dropdowns)
  // ============================================================================
  @readonly entity TicketCategories as projection on db.TicketCategory;
  @readonly entity TicketPriorities as projection on db.TicketPriority;
  @readonly entity TicketStatuses   as projection on db.TicketStatus;
  @readonly entity OrderStatuses    as projection on db.OrderStatus;
  @readonly entity CustomerTiers    as projection on db.CustomerTier;

  // ============================================================================
  // AI AUDIT LOG — written by orchestrator, read by admins
  // ============================================================================
  entity AiInteractions as projection on db.AiInteractions;

  // ============================================================================
  // CUSTOM FUNCTIONS — read-only operations the AI calls
  // ============================================================================

  /**
   * Search tickets by multiple criteria. Returns an array of matching tickets.
   */
  function searchTickets(
    query      : String,
    status     : String,
    priority   : String,
    customerID : UUID,
    limit      : Integer
  ) returns array of Tickets;

  /**
   * Returns everything Claude needs to reason about a ticket:
   * the ticket itself, the customer, the related order (if any),
   * order line items, and the comment history.
   */
  function getTicketContext(
    ticketID : UUID
  ) returns TicketContextPayload;

  /**
   * Aggregations for dashboards: open ticket counts by status,
   * priority, and category.
   */
  function getTicketAnalytics() returns TicketAnalyticsPayload;

  // Custom return types — composable structures
  type TicketContextPayload {
    ticketNumber : String;
    summary      : String;
    customer     : CustomerSummary;
    order        : OrderSummary;
    history      : array of CommentSummary;
  }

  type CustomerSummary {
    name        : String;
    email       : String;
    tier        : String;
    country     : String;
    totalSpent  : Decimal;
    joinedOn    : Date;
  }

  type OrderSummary {
    orderNumber : String;
    status      : String;
    orderDate   : DateTime;
    totalAmount : Decimal;
    itemCount   : Integer;
  }

  type CommentSummary {
    timestamp  : DateTime;
    authorType : String;
    authorName : String;
    message    : String;
  }

  type TicketAnalyticsPayload {
    totalTickets     : Integer;
    openTickets      : Integer;
    criticalOpen     : Integer;
    byStatus         : array of CountByCode;
    byPriority       : array of CountByCode;
    byCategory       : array of CountByCode;
  }

  type CountByCode {
    code  : String;
    count : Integer;
  }
}