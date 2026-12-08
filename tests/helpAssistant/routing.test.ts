import { planForQuestion } from "../../src/helpAssistant/routing";

const kind = (...messages: string[]) => planForQuestion(messages).kind;

describe("planForQuestion", () => {
  it("how-to questions stay cheap", () => {
    expect(kind("Como faço para criar um projeto?")).toBe("simple");
    expect(kind("How do I add a client?")).toBe("simple");
    expect(kind("onde fica o botão de invoice")).toBe("simple");
    expect(planForQuestion(["Como faço para criar um projeto?"])).toEqual({ kind: "simple", effort: "low", maxRounds: 8 });
  });

  it("data questions get medium effort", () => {
    expect(kind("provide only the jobs that has a lower margin only")).toBe("data");
    expect(kind("quantas faturas vencidas eu tenho?")).toBe("data");
    expect(kind("liste os projetos ativos")).toBe("data");
    expect(kind("top 10 clientes por valor")).toBe("data");
    expect(planForQuestion(["liste os projetos ativos"]).effort).toBe("medium");
  });

  it("investigative questions get the most reasoning and rounds", () => {
    expect(kind("por que a margem do projeto 25 Main St está negativa?")).toBe("investigative");
    expect(kind("what changed in my invoices this month?")).toBe("investigative");
    expect(kind("existe alguma anomalia nos meus projetos?")).toBe("investigative");
    expect(kind("qual a tendência de faturamento?")).toBe("investigative");
    expect(kind("Dame un panorama de riesgos")).toBe("investigative");
    expect(planForQuestion(["investigue meus projetos"])).toEqual({ kind: "investigative", effort: "high", maxRounds: 14 });
  });

  it("short follow-ups inherit the previous question's weight", () => {
    expect(kind("por que a margem caiu nos projetos?", "só os de NH")).toBe("investigative");
    expect(kind("liste os projetos ativos", "todos")).toBe("data");
    expect(kind("como faço para criar um projeto?", "e depois?")).toBe("simple");
    // pergunta longa nova não herda
    expect(kind("por que a margem caiu nos projetos?", "como faço para criar um novo cliente nesta tela?")).toBe("simple");
  });

  it("empty or small talk is simple", () => {
    expect(kind("")).toBe("simple");
    expect(kind("obrigado!")).toBe("simple");
  });
});
