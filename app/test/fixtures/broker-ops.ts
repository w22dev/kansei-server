/**
 * The administration requests the Mac app's broker passes on to the server as they are (`BrokerOps.passed` in the
 * native source, which is not in the public repository). Everything else, `prepare` and `commit` above all, reaches the
 * server only after the owner confirms it with Touch ID. `test-native/broker-protocol.test.ts` checks this list against
 * the broker's own.
 */
export const BROKER_PASSED = ['hello', 'devices', 'workspace.location', 'pair.start', 'pair.status', 'pair.cancel'];
