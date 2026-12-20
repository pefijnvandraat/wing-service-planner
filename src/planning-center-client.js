const API_BASE_URL = "https://api.planningcenteronline.com";

function normalizePath(path) {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    return path;
  }

  return path.startsWith("/") ? `${API_BASE_URL}${path}` : `${API_BASE_URL}/${path}`;
}

function encodeBasicAuth(clientId, secret) {
  return Buffer.from(`${clientId}:${secret}`, "utf8").toString("base64");
}

export class PlanningCenterClient {
  constructor({
    clientId = process.env.PLANNING_CENTER_CLIENT_ID,
    secret = process.env.PLANNING_CENTER_SECRET,
    accessToken,
    userAgent = process.env.PLANNING_CENTER_USER_AGENT || "FOH Service Planner (local script)"
  } = {}) {
    if (!accessToken && (!clientId || !secret)) {
      throw new Error(
        "Planning Center credentials are required. Set PLANNING_CENTER_CLIENT_ID and PLANNING_CENTER_SECRET."
      );
    }

    this.authorization = accessToken ? `Bearer ${accessToken}` : `Basic ${encodeBasicAuth(clientId, secret)}`;
    this.userAgent = userAgent;
  }

  async request(path, { searchParams } = {}) {
    const url = new URL(normalizePath(path));
    for (const [key, value] of Object.entries(searchParams || {})) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: this.authorization,
        "User-Agent": this.userAgent
      }
    });

    const text = await response.text();
    const data = text ? JSON.parse(text) : null;

    if (!response.ok) {
      const detail = data?.errors?.map((error) => error.detail || error.title).join("; ") || response.statusText;
      throw new Error(`Planning Center API ${response.status}: ${detail}`);
    }

    return data;
  }

  serviceTypes({ perPage = 50, offset = 0 } = {}) {
    return this.request("/services/v2/service_types", {
      searchParams: { per_page: perPage, offset }
    });
  }

  plans(serviceTypeId, { perPage = 25, offset = 0, order = "-sort_date" } = {}) {
    if (!serviceTypeId) {
      throw new Error("A service type id is required.");
    }

    return this.request(`/services/v2/service_types/${serviceTypeId}/plans`, {
      searchParams: { per_page: perPage, offset, order }
    });
  }

  plan(serviceTypeId, planId) {
    return this.request(`/services/v2/service_types/${serviceTypeId}/plans/${planId}`);
  }

  planItems(serviceTypeId, planId) {
    return this.request(`/services/v2/service_types/${serviceTypeId}/plans/${planId}/items`, {
      searchParams: {
        per_page: 100,
        include: "item_notes,key,arrangement,song"
      }
    });
  }

  planPeople(serviceTypeId, planId) {
    return this.request(`/services/v2/service_types/${serviceTypeId}/plans/${planId}/team_members`, {
      searchParams: {
        per_page: 100,
        include: "person,team"
      }
    });
  }
}
