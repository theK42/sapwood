// Validating on a server while a full validation runs there in the background (DESIGN §12.4
// step 4): the server answers 202 with how far it has got; the CLI waits, saying so, and then
// gives the counts.
import { describe, expect, it } from "vitest";
import { Client, RemoteBackend } from "./remote.ts";

describe("validate on a server", () => {
  it("waits out a full validation in the background, hearing how far it has got", async () => {
    const answers = [
      { status: 202, body: { validating: { done: 10, total: 100 } } },
      { status: 202, body: { validating: { done: 60, total: 100 } } },
      { status: 200, body: { errors: 2, warnings: 0, total: 2, offset: 0, issues: [] } },
    ];
    const asked: string[] = [];
    const fetch = async (url: string) => {
      asked.push(url);
      const a = answers.shift()!;
      return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
    };
    const b = new RemoteBackend(new Client("http://sapwood.test", "token", fetch), "main", { head: true });
    const heard: number[] = [];
    let waits = 0;
    b.onValidating = (at) => heard.push(at.done);
    b.sleep = async () => void waits++;
    expect(await b.validate({ limit: 0 })).toMatchObject({ errors: 2 });
    expect(heard).toEqual([10, 60]);
    expect(waits).toBe(2);
    expect(asked).toEqual(Array(3).fill("http://sapwood.test/api/branches/main/validate?limit=0"));
  });
});
