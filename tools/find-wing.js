#!/usr/bin/env node
/**
 * Find a WING on the local network.
 *
 * Read-only. Tries both documented discovery mechanisms:
 *   1. OSC "/?" broadcast on UDP 2223
 *   2. the literal "WING?" datagram on UDP 2222
 *
 * Either way the desk answers with a comma-separated identity string:
 *   WING,<ip>,<name>,<model>,<serial>,<firmware>
 */
import dgram from "node:dgram";
import { encodeOscMessage, decodeOscMessage } from "../src/osc.js";

const WAIT_MS = Number(process.argv[2] || 4000);
const found = new Map();

function report(source, remote, text) {
  if (found.has(remote.address)) return;
  found.set(remote.address, true);
  console.log(`  ${remote.address.padEnd(16)} via ${source}`);
  console.log(`      ${text}`);
}

const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

socket.on("message", (message, remote) => {
  let text = "";
  try {
    const decoded = decodeOscMessage(message);
    text = `${decoded.address} ${decoded.args.join(", ")}`;
  } catch {
    text = message.toString("utf8").replace(/\0/g, "");
  }
  if (/wing/i.test(text) || text.includes(",")) {
    report("2223", remote, text.trim());
  }
});

socket.bind(() => {
  socket.setBroadcast(true);
  console.log(`Searching for a WING (${WAIT_MS} ms)...\n`);
  const osc = encodeOscMessage("/?");
  for (const target of ["255.255.255.255", "192.168.1.255"]) {
    socket.send(osc, 2223, target);
  }
});

// The spec also describes a plain-text discovery on 2222.
const plain = dgram.createSocket({ type: "udp4", reuseAddr: true });
plain.on("message", (message, remote) => {
  const text = message.toString("utf8").replace(/\0/g, "").trim();
  if (text) report("2222", remote, text);
});
plain.bind(() => {
  plain.setBroadcast(true);
  const probe = Buffer.from("WING?", "ascii");
  for (const target of ["255.255.255.255", "192.168.1.255"]) {
    plain.send(probe, 2222, target);
  }
});

setTimeout(() => {
  if (!found.size) {
    console.log("  no WING replied.");
  }
  socket.close();
  plain.close();
}, WAIT_MS);
