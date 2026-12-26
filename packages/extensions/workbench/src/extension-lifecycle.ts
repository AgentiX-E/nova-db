/**
 * Workbench bridge for extension lifecycle actions.
 *
 * The Workbench extension never imports the node package: it exposes the
 * closed action set over its own routes and forwards every request to a
 * host-supplied control. The node composition root wires that control to the
 * lifecycle surface, so a Workbench action runs through the same approval
 * gate, ledger and error catalogue as the control API.
 */

/** Extension lifecycle actions a Workbench route can run, in HTTP spelling. */
export const WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS = Object.freeze([
  'install',
  'load',
  'start',
  'stop',
  'unload',
  'restart',
  'uninstall',
  'rolling-update',
] as const);

/** One extension lifecycle action accepted by the Workbench action routes. */
export type WorkbenchExtensionLifecycleAction = (typeof WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS)[number];

/**
 * Outcome the host control reports for one action. `pending` means the
 * approval gate recorded a request instead of running the action; `completed`
 * carries the snapshot or rollout the action produced.
 */
export interface WorkbenchExtensionLifecycleControlResult {
  readonly status: 'pending' | 'completed';
  readonly results: unknown;
}

/**
 * Host-supplied lifecycle control the Workbench extension calls from its
 * action routes. The host validates the body and enforces the approval gate;
 * the Workbench route only enforces the closed action path and query keys.
 */
export interface WorkbenchExtensionLifecycleControl {
  act(
    slotId: string,
    action: WorkbenchExtensionLifecycleAction,
    body: unknown,
    actor?: string,
  ):
    | WorkbenchExtensionLifecycleControlResult
    | Promise<WorkbenchExtensionLifecycleControlResult>;
}
