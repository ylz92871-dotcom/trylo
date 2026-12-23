/**
 * 开关取值的唯一来源：只放纯常量，供参数解析与各子系统共同引用，不引入运行时装配。
 * 组合根 `wiring.ts` 继续 re-export，既有消费者无需改动。
 */
export const LEARNING_SWITCH_METHOD = "method";

export type MethodLearningSwitch = typeof LEARNING_SWITCH_METHOD;
