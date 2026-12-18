/** The completion policy under which a checkpoint's coverage, check records and
 * candidate digests were computed. 1 means a checkpoint without the field. Bump it with
 * any change to the instructions, the tool menu, the reviewer text, file guidance,
 * limits, check or verifier versions, or the request parsers; the policy digest test
 * pins its inputs. Imports nothing. */
export const TASK_POLICY_VERSION = 2;
