const cds = require('@sap/cds');

module.exports = cds.service.impl(async function () {

  const { Tickets, TicketComments, Customers, Orders, OrderItems, Products } = this.entities;

  console.log('[support-service.js] Service implementation loading');

  // ==========================================================================
  // ACTION: addComment
  // ==========================================================================
  this.on('addComment', Tickets, async (req) => {
    const ticketId = req.params[0].ID || req.params[0];
    const { message, authorName, authorType } = req.data;

    if (!message || message.trim() === '') {
      return req.error(400, 'Comment message cannot be empty');
    }

    const validAuthorTypes = ['CUSTOMER', 'AGENT', 'AI', 'SYSTEM'];
    const type = (authorType || 'AGENT').toUpperCase();
    if (!validAuthorTypes.includes(type)) {
      return req.error(400, `authorType must be one of: ${validAuthorTypes.join(', ')}`);
    }

    const ticket = await SELECT.one.from(Tickets).where({ ID: ticketId });
    if (!ticket) {
      return req.error(404, `Ticket ${ticketId} not found`);
    }

    const newId = cds.utils.uuid();
    const now = new Date().toISOString();
    const newComment = {
      ID: newId,
      ticket_ID: ticketId,
      authorType: type,
      authorName: authorName || 'unknown',
      message: message,
      createdAt: now,
      createdBy: 'anonymous',
      modifiedAt: now,
      modifiedBy: 'anonymous'
    };

    await INSERT.into(TicketComments).entries(newComment);
    return newComment;
  });

  // ==========================================================================
  // ACTION: updateStatus
  // ==========================================================================
  this.on('updateStatus', Tickets, async (req) => {
    const ticketId = req.params[0].ID || req.params[0];
    const { newStatus, note } = req.data;

    const validStatuses = ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'ESCALATED'];
    if (!validStatuses.includes(newStatus)) {
      return req.error(400, `newStatus must be one of: ${validStatuses.join(', ')}`);
    }

    const ticket = await SELECT.one.from(Tickets).where({ ID: ticketId });
    if (!ticket) {
      return req.error(404, `Ticket ${ticketId} not found`);
    }

    const oldStatus = ticket.status_code;
    await UPDATE(Tickets).set({ status_code: newStatus }).where({ ID: ticketId });

    await INSERT.into(TicketComments).entries({
      ID: cds.utils.uuid(),
      ticket_ID: ticketId,
      authorType: 'SYSTEM',
      authorName: 'system',
      message: 'Status changed from ' + oldStatus + ' to ' + newStatus + (note ? ': ' + note : '')
    });

    return await SELECT.one.from(Tickets).where({ ID: ticketId });
  });

  // ==========================================================================
  // ACTION: escalate
  // ==========================================================================
  this.on('escalate', Tickets, async (req) => {
    const ticketId = req.params[0].ID || req.params[0];
    const { reason } = req.data;

    if (!reason || reason.trim() === '') {
      return req.error(400, 'Escalation reason is required');
    }

    const ticket = await SELECT.one.from(Tickets).where({ ID: ticketId });
    if (!ticket) {
      return req.error(404, `Ticket ${ticketId} not found`);
    }

    await UPDATE(Tickets).set({
      priority_code: 'CRITICAL',
      status_code: 'ESCALATED'
    }).where({ ID: ticketId });

    await INSERT.into(TicketComments).entries({
      ID: cds.utils.uuid(),
      ticket_ID: ticketId,
      authorType: 'SYSTEM',
      authorName: 'system',
      message: '[ESCALATED] ' + reason
    });

    return await SELECT.one.from(Tickets).where({ ID: ticketId });
  });

  // ==========================================================================
  // ACTION: resolve
  // ==========================================================================
  this.on('resolve', Tickets, async (req) => {
    const ticketId = req.params[0].ID || req.params[0];
    const { resolutionText } = req.data;

    if (!resolutionText || resolutionText.trim() === '') {
      return req.error(400, 'Resolution text is required to resolve a ticket');
    }

    const ticket = await SELECT.one.from(Tickets).where({ ID: ticketId });
    if (!ticket) {
      return req.error(404, `Ticket ${ticketId} not found`);
    }

    await UPDATE(Tickets).set({
      status_code: 'RESOLVED',
      resolution: resolutionText,
      resolvedAt: new Date().toISOString()
    }).where({ ID: ticketId });

    await INSERT.into(TicketComments).entries({
      ID: cds.utils.uuid(),
      ticket_ID: ticketId,
      authorType: 'AGENT',
      authorName: (req.user && req.user.id) || 'anonymous',
      message: '[RESOLVED] ' + resolutionText
    });

    return await SELECT.one.from(Tickets).where({ ID: ticketId });
  });

  // ==========================================================================
  // FUNCTION: searchTickets
  // GET /support/searchTickets(query='...', status='...', priority='...', ...)
  // ==========================================================================
  this.on('searchTickets', async (req) => {
    const { query, status, priority, customerID, limit } = req.data;
    const max = Math.min(limit || 20, 100);

    let where = {};
    if (status) where.status_code = status;
    if (priority) where.priority_code = priority;
    if (customerID) where.customer_ID = customerID;

    let q = SELECT.from(Tickets).where(where).limit(max);

    // Free-text search across subject + description
    if (query && query.trim() !== '') {
      const term = '%' + query.trim() + '%';
      q = SELECT.from(Tickets)
        .where(where)
        .and({ or: [
          { subject: { like: term } },
          { description: { like: term } },
          { ticketNumber: { like: term } }
        ]})
        .limit(max);
    }

    const results = await q;
    console.log(`[searchTickets] returned ${results.length} results`);
    return results;
  });

  // ==========================================================================
  // FUNCTION: getTicketContext  ⭐ The AI's main read entry point
  // GET /support/getTicketContext(ticketID=<uuid>)
  // ==========================================================================
  this.on('getTicketContext', async (req) => {
    const { ticketID } = req.data;

    // 1. Fetch the ticket
    const ticket = await SELECT.one.from(Tickets).where({ ID: ticketID });
    if (!ticket) {
      return req.error(404, `Ticket ${ticketID} not found`);
    }

    // 2. Fetch customer
    const customer = await SELECT.one.from(Customers).where({ ID: ticket.customer_ID });

    // 3. Fetch order (if linked)
    let order = null;
    let itemCount = 0;
    if (ticket.order_ID) {
      order = await SELECT.one.from(Orders).where({ ID: ticket.order_ID });
      if (order) {
        const items = await SELECT.from(OrderItems).where({ order_ID: ticket.order_ID });
        itemCount = items.length;
      }
    }

    // 4. Fetch comment history
    const comments = await SELECT.from(TicketComments)
      .where({ ticket_ID: ticketID })
      .orderBy('createdAt');

    // 5. Build a prose summary the AI can read at a glance
    const summary =
      `Ticket ${ticket.ticketNumber} from ${customer?.name || 'unknown customer'}` +
      (customer?.tier_code ? ` (${customer.tier_code} tier)` : '') +
      `.\nSubject: ${ticket.subject}.\n` +
      `Status: ${ticket.status_code}, Priority: ${ticket.priority_code}, Category: ${ticket.category_code}.\n` +
      (order ? `Related order: ${order.orderNumber} ($${order.totalAmount}, ${order.status_code}, ${itemCount} line items).\n` : 'No related order.\n') +
      `${comments.length} comments in thread.\n` +
      `Description: ${ticket.description}`;

    // 6. Assemble the structured payload
    const payload = {
      ticketNumber: ticket.ticketNumber,
      summary: summary,
      customer: customer ? {
        name: customer.name,
        email: customer.email,
        tier: customer.tier_code,
        country: customer.country_code,
        totalSpent: customer.totalSpent,
        joinedOn: customer.joinedOn
      } : null,
      order: order ? {
        orderNumber: order.orderNumber,
        status: order.status_code,
        orderDate: order.orderDate,
        totalAmount: order.totalAmount,
        itemCount: itemCount
      } : null,
      history: comments.map(c => ({
        timestamp: c.createdAt,
        authorType: c.authorType,
        authorName: c.authorName,
        message: c.message
      }))
    };

    console.log(`[getTicketContext] assembled payload for ${ticket.ticketNumber}: ${comments.length} comments, ${itemCount} order items`);
    return payload;
  });

  // ==========================================================================
  // FUNCTION: getTicketAnalytics
  // GET /support/getTicketAnalytics()
  // ==========================================================================
  this.on('getTicketAnalytics', async (req) => {
    const all = await SELECT.from(Tickets);

    const openStatuses = ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'ESCALATED'];
    const open = all.filter(t => openStatuses.includes(t.status_code));
    const criticalOpen = open.filter(t => t.priority_code === 'CRITICAL');

    // Helper: group and count
    const groupCount = (arr, field) => {
      const map = {};
      for (const item of arr) {
        const key = item[field] || '(none)';
        map[key] = (map[key] || 0) + 1;
      }
      return Object.entries(map).map(([code, count]) => ({ code, count }));
    };

    const payload = {
      totalTickets: all.length,
      openTickets: open.length,
      criticalOpen: criticalOpen.length,
      byStatus: groupCount(all, 'status_code'),
      byPriority: groupCount(all, 'priority_code'),
      byCategory: groupCount(all, 'category_code')
    };

    console.log(`[getTicketAnalytics] ${all.length} total, ${open.length} open, ${criticalOpen.length} critical`);
    return payload;
  });

});
