/**
 * An ACP agent whose every byte the test writes: it passes its stdin to the test's socket ($RELAY_SOCKET), and what
 * the test writes there to its stdout. See scripted-agent.ts.
 */
import { connect } from 'node:net';

const socket = connect(process.env.RELAY_SOCKET!);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('close', () => process.exit(0));
socket.on('error', () => process.exit(1));
