// Live dashboard updates: what each open dashboard may receive.
/**
 * What an agent's dashboard may receive: events about their own leads. A lead that is someone else's (or was just
 * given to someone else) arrives as "lead:removed", so it disappears from their screen.
 */
export function agentFrame(event, data, member) {
  const lead = data?.lead;
  if (event === 'lead:update' || event === 'message:new') {
    if (lead?.assignedTo === member) return JSON.stringify({ event, data });
    return lead?.phone ? JSON.stringify({ event: 'lead:removed', data: { phone: lead.phone } }) : null;
  }
  if (event === 'alert') return data?.assignedTo === member ? JSON.stringify({ event, data }) : null;
  if (event === 'team:update') return data?.memberId === member ? JSON.stringify({ event, data }) : null; // only about themselves (away / removed)
  if (event === 'lead:removed' || event === 'leads:assigned') return JSON.stringify({ event, data }); // reload: their list may have changed
  return null; // broadcasts, campaigns, settings: owners only
}
