You are in the middle of a `git merge`. The base branch `{{base}}` (other work that was merged meanwhile) is being merged into the issue branch `{{branch}}` (the implementation you are continuing), and these files conflict:

{{files}}

Resolve the conflicts in those files so that **both sides' intent is kept**:

- The base branch's changes are already merged. Do not undo them or change what they mean.
- The issue branch's changes must be kept too.
- When both sides define the same name (a CSS custom property, a constant, a function, a test name, …) with different values or behavior, keep the base branch's definition as it is and rename the issue branch's one, then update the issue branch's uses of it to the new name.
- When both sides edited the same lines (e.g. the same test assertion), write a version that satisfies both changes.
- Remove every conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`, `|||||||`).
- Change nothing beyond what resolving the conflicts needs. No refactoring, no unrelated fixes.

{{note}}
To see what each side changed in a file: `git diff HEAD...MERGE_HEAD -- <file>` (the base branch) and `git diff MERGE_HEAD...HEAD -- <file>` (the issue branch).

When you are done, `git add` the resolved files. **Do not commit, and do not run `git merge --abort`**: blindforge commits the merge and checks it.
