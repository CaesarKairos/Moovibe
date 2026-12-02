-- Permanent metadata retrieval channel. The virtual table is maintained from
-- the compact movie columns so recommendation reads never scan the catalog.
CREATE VIRTUAL TABLE movie_metadata_fts USING fts5(
  tmdb_id UNINDEXED,
  title,
  original_title,
  overview,
  genres,
  keywords,
  tokenize='unicode61 remove_diacritics 2'
);

INSERT INTO movie_metadata_fts(tmdb_id,title,original_title,overview,genres,keywords)
SELECT tmdb_id,COALESCE(title,''),COALESCE(original_title,''),COALESCE(overview,''),
       COALESCE(genres_json,''),COALESCE(keywords_json,'')
FROM movies;

CREATE TRIGGER movie_metadata_fts_insert AFTER INSERT ON movies BEGIN
  INSERT INTO movie_metadata_fts(tmdb_id,title,original_title,overview,genres,keywords)
  VALUES(NEW.tmdb_id,COALESCE(NEW.title,''),COALESCE(NEW.original_title,''),
         COALESCE(NEW.overview,''),COALESCE(NEW.genres_json,''),COALESCE(NEW.keywords_json,''));
END;

CREATE TRIGGER movie_metadata_fts_update
AFTER UPDATE OF tmdb_id,title,original_title,overview,genres_json,keywords_json ON movies BEGIN
  DELETE FROM movie_metadata_fts WHERE tmdb_id=OLD.tmdb_id;
  INSERT INTO movie_metadata_fts(tmdb_id,title,original_title,overview,genres,keywords)
  VALUES(NEW.tmdb_id,COALESCE(NEW.title,''),COALESCE(NEW.original_title,''),
         COALESCE(NEW.overview,''),COALESCE(NEW.genres_json,''),COALESCE(NEW.keywords_json,''));
END;

CREATE TRIGGER movie_metadata_fts_delete AFTER DELETE ON movies BEGIN
  DELETE FROM movie_metadata_fts WHERE tmdb_id=OLD.tmdb_id;
END;

ALTER TABLE recommendation_events ADD COLUMN metadata_count INTEGER;
ALTER TABLE recommendation_events ADD COLUMN textual_only_count INTEGER;
ALTER TABLE recommendation_events ADD COLUMN retrieval_failures_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE recommendation_events ADD COLUMN finalist_processing_json TEXT NOT NULL DEFAULT '{}';
