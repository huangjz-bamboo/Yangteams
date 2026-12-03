-- Verified public starter community only.

INSERT INTO users(id,handle,name,password) VALUES
(1,'editor','Yangteams 编辑部',NULL),
(2,'linzhou','林舟',NULL),
(3,'chenyu','陈予',NULL);

SELECT setval(pg_get_serial_sequence('users','id'),MAX(id)) FROM users;

INSERT INTO spaces(id,name,description,owner,invite,public) VALUES
(1,'山海研究社','一起读书、交换田野笔记，讨论研究里还没想明白的问题。',1,NULL,1);

SELECT setval(pg_get_serial_sequence('spaces','id'),MAX(id)) FROM spaces;

INSERT INTO members(space,user_id) VALUES
(1,1),
(1,2),
(1,3);

INSERT INTO channels(id,space,name) VALUES
(1,1,'学术客厅'),
(2,1,'文献共读'),
(3,1,'茶水间');

SELECT setval(pg_get_serial_sequence('channels','id'),MAX(id)) FROM channels;

INSERT INTO posts(id,channel,user_id,kind,title,body,created) VALUES
(1,1,3,'post','大家的田野笔记都怎么整理？','最近在把访谈手记整理成主题索引。有人试过用地点而非日期来归档吗？想听听你们的方法。',1795787043),
(2,1,2,'post','分享一本关于城市日常的书','最近重读了《街角社会》。走出图书馆再观察街区，那些看似平常的交往忽然有了新的意思。大家最近在读什么？',1795790043),
(3,1,1,'announcement','本周共读｜从街角观察城市','这一周，我们从身边的一条街出发。欢迎在回复里留下你的观察、阅读片段，或者一个还没有答案的问题。',1795792743),
(4,2,2,'post','我们的共读书单','第一本从《街角社会》开始。你希望接下来一起读哪一本？',1795790943);

SELECT setval(pg_get_serial_sequence('posts','id'),MAX(id)) FROM posts;

INSERT INTO replies(id,post,user_id,body,created) VALUES
(1,3,2,'我想从学校附近的旧书摊开始，周末带几条笔记回来。',1795793943);

SELECT setval(pg_get_serial_sequence('replies','id'),MAX(id)) FROM replies;

INSERT INTO likes(post,user_id) VALUES
(3,2),
(3,3),
(2,3);
