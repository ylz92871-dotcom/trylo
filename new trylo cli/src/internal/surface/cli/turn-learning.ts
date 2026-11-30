import type { TurnHostInput } from "./host.js";
import { createUserLearningRuntimeFor } from "./user-learning-config.js";
import { userLearningObserver } from "../../integration/user-learning/index.js";
import { topicRuntimeFor } from "./topic-wiring.js";
import { isLegacyBootstrapText } from "./user-input-source.js";
import { combineEnvelopeObservers } from "./envelope-observers.js";

/** One per-turn instance per learning domain; the same topic instance reaches observer and slot wiring. */
export function createTurnLearning(input: TurnHostInput) {
    const userLearning = input.userLearning === undefined || input.userSourceAvailable === false || isLegacyBootstrapText(input.text)
    ? undefined : createUserLearningRuntimeFor(input.userLearning, {
      workspaceRoot: input.workspaceRoot,
      ...(input.goal === undefined ? {} : { taskId: input.goal.current().createdAtTurn }),
    });
  const topics = topicRuntimeFor(input);
  const observe = userLearning === undefined && topics === undefined ? undefined
    : combineEnvelopeObservers(userLearning === undefined ? undefined : userLearningObserver(userLearning), topics?.capture);
  return { userLearning, topics, observe };
}
