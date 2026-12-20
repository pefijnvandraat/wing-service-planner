function pad4(length) {
  return (4 - (length % 4)) % 4;
}

function encodeString(value) {
  const bytes = Buffer.from(`${value}\0`, "utf8");
  return Buffer.concat([bytes, Buffer.alloc(pad4(bytes.length))]);
}

function encodeInt(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
}

function encodeFloat(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeFloatBE(value, 0);
  return buffer;
}

function inferType(value) {
  if (Number.isInteger(value)) {
    return "i";
  }

  if (typeof value === "number") {
    return "f";
  }

  return "s";
}

function encodeArgument(value, type) {
  if (type === "i") {
    return encodeInt(Number(value));
  }

  if (type === "f") {
    return encodeFloat(Number(value));
  }

  if (type === "s") {
    return encodeString(String(value));
  }

  throw new Error(`Unsupported OSC argument type: ${type}`);
}

export function encodeOscMessage(address, args = []) {
  if (!address || !address.startsWith("/")) {
    throw new Error("OSC address must start with '/'.");
  }

  const normalizedArgs = args.map((arg) => {
    if (arg && typeof arg === "object" && "type" in arg && "value" in arg) {
      return arg;
    }

    return { type: inferType(arg), value: arg };
  });

  const typeTag = `,${normalizedArgs.map((arg) => arg.type).join("")}`;
  return Buffer.concat([
    encodeString(address),
    encodeString(typeTag),
    ...normalizedArgs.map((arg) => encodeArgument(arg.value, arg.type))
  ]);
}

function readString(buffer, offset) {
  const end = buffer.indexOf(0, offset);
  if (end === -1) {
    throw new Error("Invalid OSC string: missing null terminator.");
  }

  const value = buffer.subarray(offset, end).toString("utf8");
  return {
    value,
    nextOffset: end + 1 + pad4(end + 1 - offset)
  };
}

export function decodeOscMessage(buffer) {
  const address = readString(buffer, 0);
  const typeTag = readString(buffer, address.nextOffset);
  let offset = typeTag.nextOffset;

  if (!typeTag.value.startsWith(",")) {
    throw new Error("Invalid OSC message: missing type tag.");
  }

  const args = [];
  for (const type of typeTag.value.slice(1)) {
    if (type === "i") {
      args.push(buffer.readInt32BE(offset));
      offset += 4;
    } else if (type === "f") {
      args.push(buffer.readFloatBE(offset));
      offset += 4;
    } else if (type === "s") {
      const decoded = readString(buffer, offset);
      args.push(decoded.value);
      offset = decoded.nextOffset;
    } else {
      args.push({ unsupportedType: type });
    }
  }

  return { address: address.value, args };
}
