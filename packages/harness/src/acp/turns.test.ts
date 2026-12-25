import { describe, expect, it } from "vitest";
import { TurnBook } from "./turns.ts";

describe("TurnBook", () => {
  it("the first prompt while idle starts a turn", () => {
    const b = new TurnBook();
    expect(b.prompt(1)).toEqual({ startsTurn: true, selfClosed: false });
    expect(b.turn).toBe("user");
    expect(b.promptOpen).toBe(true);
  });

  it("a second prompt while a turn runs is a steer, not a new turn", () => {
    const b = new TurnBook();
    b.prompt(1);
    expect(b.prompt(2)).toEqual({ startsTurn: false, selfClosed: false });
    expect(b.turn).toBe("user");
  });

  it("a prompt while Waiting (no turn, prompt open) starts a turn", () => {
    const b = new TurnBook();
    b.prompt(1);
    expect(b.stopHook(true)).toBe(true);
    expect(b.turn).toBe("none");
    expect(b.promptOpen).toBe(true);
    expect(b.prompt(2)).toEqual({ startsTurn: true, selfClosed: false });
    expect(b.turn).toBe("user");
  });

  it("the older prompt resolving while a newer is open is taken over", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.prompt(2);
    expect(b.resolved(1)).toBe("taken_over");
    expect(b.turn).toBe("user");
    expect(b.promptOpen).toBe(true);
  });

  it("the newest prompt resolving ends the turn", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.prompt(2);
    b.resolved(1);
    expect(b.resolved(2)).toBe("ends_turn");
    expect(b.turn).toBe("none");
    expect(b.promptOpen).toBe(false);
  });

  it("the newest prompt resolving with no turn open is nothing", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.stopHook(true);
    expect(b.resolved(1)).toBe("nothing");
    expect(b.turn).toBe("none");
    expect(b.promptOpen).toBe(false);
  });

  it("own Stop with holding tasks ends the user turn and keeps the prompt open", () => {
    const b = new TurnBook();
    b.prompt(1);
    expect(b.stopHook(true)).toBe(true);
    expect(b.turn).toBe("none");
    expect(b.promptOpen).toBe(true);
  });

  it("own Stop with nothing holding leaves the user turn to the prompt's answer", () => {
    const b = new TurnBook();
    b.prompt(1);
    expect(b.stopHook(false)).toBe(false);
    expect(b.turn).toBe("user");
    expect(b.resolved(1)).toBe("ends_turn");
  });

  it("own Stop with no prompt open does not end a user turn", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.resolved(1);
    expect(b.stopHook(true)).toBe(false);
  });

  it("an update with no turn open starts a self turn once", () => {
    const b = new TurnBook();
    expect(b.update()).toEqual({ startsSelfTurn: true });
    expect(b.update()).toEqual({ startsSelfTurn: false });
    expect(b.turn).toBe("self");
  });

  it("an update during a user turn starts nothing", () => {
    const b = new TurnBook();
    b.prompt(1);
    expect(b.update()).toEqual({ startsSelfTurn: false });
    expect(b.turn).toBe("user");
  });

  it("own Stop ends a self turn", () => {
    const b = new TurnBook();
    b.update();
    expect(b.stopHook(false)).toBe(true);
    expect(b.turn).toBe("none");
  });

  it("a self turn ends when the open prompt resolves", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.stopHook(true);
    b.update();
    expect(b.resolved(1)).toBe("ends_turn");
    expect(b.turn).toBe("none");
  });

  it("a prompt while a self turn is open closes it and starts a turn", () => {
    const b = new TurnBook();
    b.update();
    expect(b.prompt(1)).toEqual({ startsTurn: true, selfClosed: true });
    expect(b.turn).toBe("user");
  });

  it("closeAll ends whatever is open", () => {
    const b = new TurnBook();
    b.prompt(1);
    b.prompt(2);
    expect(b.closeAll()).toBe(true);
    expect(b.turn).toBe("none");
    expect(b.promptOpen).toBe(false);
    expect(b.closeAll()).toBe(false);
    b.update();
    expect(b.closeAll()).toBe(true);
  });
});
