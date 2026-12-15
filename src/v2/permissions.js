// The three bundles in dsh-base 0.3.0-rc.2. A user profile can change or
// remove a bundle. Never offer a familiar name for different permissions.
const presets = [
  ['read-only', 'Read-only', 'ask', 'Harness requests approval for writes.'],
  ['workspace-write', 'Workspace write', 'ask', 'Write in the workspace. Wider access requires approval.'],
  ['danger-full-access', 'Full access', 'never', 'Run commands and change files without the Harness sandbox.'],
];

export const permissionChoices = [
  ['default', 'Harness default', 'Use the default permission preset in Harness.'],
  ...presets.map(([id, label, , description]) => [id, label, description]),
];

// Called in the SDK worker. The native log owns restored permissions. Reading
// the selection never writes a setting, even if the ACP index is stale.
export function permissionState(service, session, selection) {
  const available = presets.filter(([id, , approval]) => {
    try {
      const spec = service.resolve(id);
      return spec.sandbox === id && spec.approval === approval;
    } catch { return false; }
  }).map(([id]) => id);
  if (!service) {
    if (selection !== undefined) throw new Error('Permission presets unavailable');
    return { available, current: 'default', full: false };
  }
  const fallback = service.defaultPreset;
  if (selection !== undefined) {
    const target = selection === 'default' ? fallback : selection;
    if (selection !== 'default' && !available.includes(target)) throw new Error('Unsupported preset');
    service.set(session, target);
    if (service.current(session) !== target) throw new Error('Preset did not take effect');
  }
  const current = service.current(session);
  const full = current !== 'custom' && service.resolve(current).sandbox === 'danger-full-access';
  return { available, current: available.includes(current) ? current : 'default',
    isDefault: current === fallback, full };
}
