globalThis.fetch = async (input, options = {}) => {
  const url = String(input);
  if (url.startsWith("https://api.planningcenteronline.com/services/v2/service_types?")) {
    const expected = `Basic ${Buffer.from("test-id:test-secret").toString("base64")}`;
    if (options.headers.Authorization !== expected) throw new Error("Personal token was not sent correctly.");
    return Response.json({ data: [{ id: "1", type: "ServiceType", attributes: { name: "Sunday" } }] });
  }
  if (url === "https://api.planningcenteronline.com/oauth/token") {
    const code = options.body.get("code");
    const organization = code === "church-two" ? "2" : "1";
    return Response.json({
      access_token: `access-${organization}`, refresh_token: `refresh-${organization}`, expires_in: 3600
    });
  }
  if (url === "https://api.planningcenteronline.com/oauth/userinfo") {
    const organization = options.headers.Authorization.endsWith("-2") ? "2" : "1";
    return Response.json({ organization_id: organization, organization_name: `Church ${organization}` });
  }
  if (url === "https://api.planningcenteronline.com/oauth/revoke") return new Response("");
  throw new Error(`Unexpected mock request: ${url}`);
};
