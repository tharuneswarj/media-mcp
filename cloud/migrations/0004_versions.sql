-- An edit is a version of the picture it was made from. All versions of a picture share its "stack", and also
-- its folder, favourite and deleted values. The version shown is the one with the latest "chosen".
ALTER TABLE media ADD COLUMN stack TEXT NOT NULL DEFAULT ''; -- the first version's path
ALTER TABLE media ADD COLUMN chosen TEXT NOT NULL DEFAULT '';
ALTER TABLE media ADD COLUMN favourite INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN deleted TEXT; -- when it was put in Deleted
UPDATE media SET stack = path, chosen = created;

-- Edits made before this: join each to its one source, unless they were put in different folders. A source may be stored as a link.
CREATE TABLE edit_sources AS
  SELECT path, folder, CASE WHEN instr(source, '/f/') > 0 AND instr(source, '?') > 0
    THEN substr(source, instr(source, '/f/') + 3, instr(source, '?') - instr(source, '/f/') - 3) ELSE source END AS source
  FROM (SELECT path, folder, json_extract(sidecar, '$.source_files[0]') AS source FROM media
        WHERE kind = 'image' AND sidecar IS NOT NULL AND json_array_length(sidecar, '$.source_files') = 1);
WITH RECURSIVE chain (path, root, folder) AS (
  SELECT m.path, m.path, m.folder FROM media m
    WHERE NOT EXISTS (SELECT 1 FROM edit_sources e JOIN media s ON s.path = e.source AND s.folder = e.folder WHERE e.path = m.path)
  UNION
  SELECT e.path, chain.root, e.folder FROM edit_sources e JOIN chain ON e.source = chain.path AND e.folder = chain.folder
)
UPDATE media SET stack = COALESCE((SELECT root FROM chain WHERE chain.path = media.path), path);
DROP TABLE edit_sources;
CREATE INDEX media_stack ON media (stack, created);
