# Observation 专用类别与视觉维度

本 reference 只服务事实召回和初始路由，不包含“是否值得单独制作”的门槛。直接可见本体必须先记录；独立制作、并入角色形态、并入场景组件、合并群演体系或排除由 production 阶段决定。

## actor

- 所有实际可见的人类、拟人主体、人形仿生体、非人单体、可辨识 NPC、群体体系和机械人格体均可建立 actor observation。
- `sourceCategory` 只是初始路线：需要具体身份连续性的可先标 `character`；可替换岗位或群体体系可先标 `extra`；主要设计难点为非人解剖、肢体和表面系统的可先标 `creature`；不确定写 `unknown`。
- 人物视觉事实包括年龄阶段、体型比例、脸部、发型、肤色、身体标记、义肢、完整服装体系、材质、颜色和稳定造型状态。
- 生物视觉事实包括体型尺度、身体轮廓、头身结构、肢体数量与连接、翼、角、尾、眼、口器、皮毛、鳞片、甲壳、颜色、纹样和稳定标记。
- 群体视觉事实包括共同制服、配色、岗位标记、成员构成、物种构成、机械型号规律和必要分型。
- 性格、能力、职责、阵营行为、动作、台词、普通姿势、表情和手持物不是主体外观事实。

## place

- 实际承载画面的地点、建筑空间、房间、自然环境、标志性地貌和可进入环境模块建立 place observation，初始 `sourceCategory` 为 `scene`。
- 场景视觉事实包括尺度、平面关系、出入口、层级、固定结构、地标、材质、主色、永久陈设、相邻关系和结构性状态。
- 昼夜、普通天气、临时烟雾、人物调度、镜头运动和剧情事件不是稳定空间形态，但可作为剧本事实保留。
- 只在对白、旁白、路牌、计划或人物表中提到的地点不建立 direct appearance；通过屏幕、照片、投影、壁画、记忆画面或远景清楚呈现时可建立 clear_media appearance。

## object

- 实际可见的持有物、工具、武器、文件、票证、容器、设备、家具、载具、机器、机械部件、服装、可穿戴物和场景固定设施均建立 object observation。
- 可分离物件初始 `sourceCategory` 为 `prop`；门、锁、柜台、阀门、棚顶、楼梯、窗等固定组件初始可写 `scene`，表示归属待 production 判断，不表示删除本体。
- 物件视觉事实包括尺寸比例、整体轮廓、部件连接、机械结构、材质、颜色、纹样、标识、穿戴结构、展开方式和明确功能形态。
- 用途推测、操作过程、持有人身份、普通开关状态、轻微污损和不可见内部机制不是稳定视觉事实。
- 媒介载体和媒介内容分开观察：屏幕、照片实物、相框或投影设备是 object；其中清楚呈现的人物、生物或场景按内容本体建立 clear_media observation。

## 关系与粒度

- 同一块中的整体空间、固定设施、容器、组成部件和被持有物可以同时记录。
- 能明确判断时使用 `part_of`、`contains`、`held_by`、`transferred_to`、`worn_by`、`located_in`、`member_of` 等关系，避免后续把关系误判为同一实体。
- 服装、面具、徽章、手套、靴子即使最终并入角色形态，也必须在 Observation 保留 object 事实。
- 可区分的群体成员逐实例保留；不可区分群众只建立体系，不按人数虚构成员。

## Wire V2 视觉 cue 维度

每个 visual cue 的 `d` 必须从下列受控值中选择；本地会由 `d` 确定性派生 `formRelevant`，Agent 不得自行命名维度或填写制作判定：

- `body`、`wardrobe`、`marking`、`stable_state`、`silhouette`、`material`、`color`、`structure`、`wear_configuration`、`functional_form`、`layout`、`fixed_structure`、`permanent_dressing`、`structural_state`：本地派生为 `formRelevant=true`。这些是可比较的稳定外观/结构事实，后续可作为视觉形态分区证据。
- `relation_context`、`staging_location`、`interaction`、`transient`：本地派生为 `formRelevant=false`。它们仍是剧本事实并保留原文证据，但不能单独触发视觉形态拆分。

同一 cue 只标注它最直接的一种维度。拿取、放置、佩戴位置、相邻物、人物调度、普通开关、普通污损、光照和临时效果优先使用 `interaction`、`staging_location` 或 `transient`；不要把它们伪装成稳定外观。
