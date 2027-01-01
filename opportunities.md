Build a dry run on the existing planner first. Show the winning side, the reason for each deletion, and the two timestamps for an unresolved conflict. A test should compare every file and both state files byte for byte before and after the preview.

Record the last shared content hash in a versioned catalog so deleting one copy while editing the other can raise a conflict. Exercise a mixed pair of old and new catalogs and an interrupted upgrade before changing the default deletion policy.

Add a recovery journal for an interrupted run. Test a full disk between the two manifest writes and a process exit after the first unlink. A retry should explain which work completed before it resumes.
