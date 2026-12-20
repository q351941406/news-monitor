# 统一语言 (Ubiquitous Language)

## 核心术语

| 术语       | 定义                             | 别称（禁止）        |
| ---------- | -------------------------------- | ------------------- |
| RawItem    | 从外部源抓取的原始数据条目       | raw data, news item |
| AIAnalysis | AI 对 RawItem 的摘要和详情       | summary, analysis   |
| TopicGroup | 相关的 AI 分析结果按主题聚合     | topic, group        |
| NewsSource | 外部数据源的适配器               | source, scraper     |
| AIService  | LLM 调用的抽象接口               | AI client, LLM      |
| 待归组内容 | 未读、且没挂上任何主题组的条目   | 孤儿条目, pending   |
| 收录判定   | 抓取后由 AI 判断条目是否值得收录 | 过滤词表, filter    |

## 动作

| 动作      | 含义                                                            |
| --------- | --------------------------------------------------------------- |
| fetch     | 从外部源获取原始数据，不写 DB                                   |
| scrape    | 从外部源抓取数据并写入 DB                                       |
| 筛选      | 对抓取结果做收录判定；不收录的条目不进入 raw_items（目前仅 X）  | 过滤       |
| enrich    | 调用 AI 生成摘要/主题；普通源在 enrich 阶段，X 在抓取时一次完成 | 富化       |
| process   | 调用 AI 生成摘要                                                |
| aggregate | 将相关条目聚合成主题组                                          |
| 落组      | 条目被关联进某个主题组                                          | 归档, 归类 |
| 重入队    | 把条目放回聚合队列等待再聚类                                    | 重新聚合   |
