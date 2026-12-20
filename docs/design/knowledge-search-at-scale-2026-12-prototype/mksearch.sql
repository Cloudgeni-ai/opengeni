insert into search select v.account_id, v.entry_id, v.revision_id, 0, setweight(to_tsvector('simple', max(e.title)),'A') || setweight(to_tsvector('simple', string_agg(v.text,' ' order by v.chunk_index)),'B') from vectors v join entries e on e.account_id=v.account_id and e.id=v.entry_id where v.field='content' group by 1,2,3;
create index search_gin on search using gin(search_vector);
create index entries_pub on entries(account_id, published_revision_id);
vacuum analyze;
select pg_size_pretty(pg_total_relation_size('vectors')) v, pg_size_pretty(pg_relation_size('vectors')) heap, pg_size_pretty(pg_total_relation_size('search')) s;
