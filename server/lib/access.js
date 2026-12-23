// Who can see which leads.
//   admin   - every lead
//   manager - every lead in their team
//   member  - leads in their team that are assigned to them or unassigned
export function leadScope(user) {
  if (user?.role === 'admin') return { where: '1 = 1', params: [] };
  if (user?.role === 'manager') return { where: 'leads.team = ?', params: [user.team] };
  if (user?.role === 'member') {
    return {
      where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)',
      params: [user.team, user.id],
    };
  }
  return { where: '1 = 0', params: [] };
}

// Fetch a lead only if the user is authorized to access it under leadScope.
export function findAccessibleLead(db, user, leadId) {
  const scope = leadScope(user);
  return db.prepare(`SELECT * FROM leads WHERE id = ? AND (${scope.where})`).get(leadId, ...scope.params) ?? null;
}
