/**
 * Minimal fake WING for UI testing without the desk.
 * Responds to bare GETs on /fx/N and /fx/N/<child> with the exact reply shapes
 * captured from the real console on 2026-09-29.
 */
import dgram from "node:dgram";
import { decodeOscMessage, encodeOscMessage } from "../src/osc.js";

const PORT = Number(process.argv[2] || 3223);

const SLOTS = {
  1: {
    model: "V-ROOM",
    params: {
      fxmix: ["100", 1, 100],
      pdel: ["0", 0, 0],
      size: ["11", 0.2041, 10],
      dcy: ["1.09", 0.45, 1.0850845575332642],
      dens: ["30", 1, 30],
      erlvl: ["30", 0.3, 30],
      lmult: ["1.00", 0.5, 1],
      hmult: ["0.72", 0.43, 0.7244360446929932],
      lc: ["136", 0.64, 136.0470733642578],
      hc: ["6k0", 0.74, 6039.90380859375],
      frz: ["0", 0, 0],
      erl: ["10", 0.05, 10],
      err: ["5", 0.025, 5],
      add: ["0", 0, 0],
      lvl: ["0", 0.5, 0]
    }
  },
  4: {
    model: "ST-DL",
    params: {
      fxmix: ["100", 1, 100],
      time: ["350", 0.35, 350],
      mode: ["ST"],
      fact: ["1.00", 0.5, 1],
      feed: ["25", 0.25, 25]
    }
  },
  6: { model: "NONE", params: {} }
};

const STATUS = { $esrc: ["0", 0, 0], $emode: ["M"], $a_chn: ["53", 0.6974, 53], $a_pos: ["1", 1, 1] };

const socket = dgram.createSocket("udp4");

socket.on("message", (message, remote) => {
  let decoded;
  try {
    decoded = decodeOscMessage(message);
  } catch {
    return;
  }

  const address = decoded.address;
  const reply = (args) => {
    const packet = encodeOscMessage(address, args);
    socket.send(packet, remote.port, remote.address);
  };

  const container = /^\/fx\/(\d+)$/.exec(address);
  if (container) {
    const slot = SLOTS[container[1]];
    if (!slot) return;
    const names = ["mdl", "fxmix", ...Object.keys(STATUS), ...Object.keys(slot.params).filter((n) => n !== "fxmix")];
    reply(names.map((value) => ({ type: "s", value })));
    return;
  }

  const leaf = /^\/fx\/(\d+)\/(.+)$/.exec(address);
  if (leaf) {
    const slot = SLOTS[leaf[1]];
    if (!slot) return;
    const name = leaf[2];
    if (name === "mdl") {
      reply([{ type: "s", value: slot.model }]);
      return;
    }
    const value = slot.params[name] || STATUS[name];
    if (!value) return;
    reply(
      value.map((v, i) =>
        typeof v === "string" ? { type: "s", value: v } : { type: i === 2 && Number.isInteger(v) ? "i" : "f", value: v }
      )
    );
  }
});

socket.bind(PORT, () => console.log(`fake WING listening on ${PORT}`));
