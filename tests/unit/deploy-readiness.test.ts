import { describe, expect, it } from "vitest";
import {
  findUnprovisionedDatabases,
  isPlaceholderDatabaseId,
} from "../../scripts/check-deploy-readiness";

describe("deploy:check", () => {
  it("classifies database_id not-a-uuid as placeholder=true", () => {
    expect(isPlaceholderDatabaseId("not-a-uuid")).toBe(true);
  });

  it("names the bindings still holding placeholders, ignoring provisioned ones", () => {
    expect(
      findUnprovisionedDatabases([
        {
          binding: "DB_TRANSIT",
          database_name: "transit-status-db",
          database_id: "11111111-1111-1111-1111-111111111111",
        },
        {
          binding: "DB_NOTIFICATIONS",
          database_name: "push-notifications-db",
          database_id: "cf91ec5c-fa77-4d49-ad8e-e22921b996b2",
        },
        { binding: "", database_name: "x-db", database_id: "cf91ec5c-fa77-4d49-ad8e-e22921b996b2" },
      ]),
    ).toEqual(["DB_TRANSIT", "(unnamed binding)"]);
  });
});
