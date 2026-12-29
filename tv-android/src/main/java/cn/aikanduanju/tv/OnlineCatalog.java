package cn.aikanduanju.tv;

import java.io.IOException;
import java.util.*;
import org.json.*;

// A menu belongs to exactly one authorized home response. Card tags are never menu entries.
final class OnlineCatalog {
    static final String RANK="rank";
    static String refreshLabel(String name,boolean failed){
        // Retain a useful platform name even on the compact six-channel header.
        String shortName=name.trim().replaceFirst("[（(].*$","").replaceFirst("(短剧|剧场|漫剧)$","").trim();
        if("腾讯火龙".equals(shortName))shortName="火龙";
        if("百度好看".equals(shortName))shortName="好看";
        if(shortName.isEmpty())shortName=name.trim();
        return (failed?"重试":"刷新")+shortName;
    }
    static final List<String> GROUPS=Arrays.asList("channel","genre","topic","setting","attraction","item");
    static String groupName(String key){
        switch(key){
            case "channel":return "频道";
            case "rank":return "榜单";
            case "genre":return "题材";
            case "topic":return "专题";
            case "setting":return "设定";
            case "attraction":return "看点";
            case "item":return "画风";
            default:return "分类";
        }
    }
    static final class Field {
        final String key,name;
        final Map<String,String> values;
        Field(String key,String name,Map<String,String> values){
            this.key=key;this.name=name;this.values=Collections.unmodifiableMap(values);
        }
        String label(){
            if("sort_type".equals(key))return "排序";
            return name.startsWith("全部")&&name.length()>2?name.substring(2):name;
        }
        String selectedValue(Map<String,String> draft){
            String value=draft.get(key);
            if(value==null||value.isEmpty())return "sort_type".equals(key)?"默认":"全部";
            return values.get(value);
        }
        List<String> labels(){
            List<String> names=new ArrayList<>(values.values());
            if("sort_type".equals(key))names.set(0,"默认");
            return names;
        }
        int index(Map<String,String> applied){
            return Math.max(0,new ArrayList<>(values.keySet()).indexOf(applied.get(key)));
        }
        void assign(Map<String,String> draft,int index){
            String value=new ArrayList<>(values.keySet()).get(index);
            if(value.isEmpty())draft.remove(key);else draft.put(key,value);
        }
    }
    static final class Section {
        final String id,name,group;
        final List<Field> fields;
        Section(String id,String name,String group,List<Field> fields){
            this.id=id;this.name=name;this.group=group;this.fields=Collections.unmodifiableList(fields);
        }
        boolean ranked(){return RANK.equals(group);}
        Field primary(){
            for(Field field:fields)if("background".equals(field.key))return field;
            return fields.isEmpty()?null:fields.get(0);
        }
        // Only declared keys and exact option values from this section may be forwarded.
        JSONObject encode(Map<String,String> selected)throws IOException,JSONException{
            JSONObject out=new JSONObject();
            int matched=0;
            for(Field field:fields){
                if(!selected.containsKey(field.key))continue;
                String value=selected.get(field.key);
                if(!field.values.containsKey(value))throw new IOException("此筛选项已失效");
                if(!value.isEmpty())out.put(field.key,value);
                matched++;
            }
            if(matched!=selected.size())throw new IOException("分类筛选已变化");
            return out;
        }
        String selection(Map<String,String> selected){
            return selection(selected,true);
        }
        String selection(Map<String,String> selected,boolean includeName){
            StringBuilder label=new StringBuilder(includeName?name:"");
            for(Field f:fields){
                String v=selected.get(f.key);
                if(v!=null&&!v.isEmpty()&&f.values.containsKey(v)){
                    if(label.length()>0)label.append(" · ");
                    label.append(f.values.get(v));
                }
            }
            return label.toString();
        }
    }

    final String source,homeTid,recommendTid;
    final boolean reported,supportsRecommend;
    final Map<String,Section> byId;
    final List<Section> ranks,categories;
    final List<String> groups;
    final Section all;
    private final Directory owner;

    OnlineCatalog(Directory directory,String source,JSONObject home){
        owner=directory;
        this.source=source;
        homeTid=text(home,"homeTid");recommendTid=text(home,"recommendTid");
        supportsRecommend=home.optBoolean("supportsRecommend",false);
        JSONArray items=home.optJSONArray("classes");
        JSONObject filters=home.optJSONObject("filters");
        reported=items!=null;
        Map<String,Section> menu=new LinkedHashMap<>();
        Set<String> duplicate=new HashSet<>();
        if(items!=null)for(int i=0;i<items.length();i++){
            JSONObject item=items.optJSONObject(i);
            if(!directory.allowed(item)||!item.optString("source",source).equals(source))continue;
            String id=text(item,"id"),name=text(item,"name"),group=text(item,"group");
            if(id.isEmpty()||name.isEmpty())continue;
            if(group.isEmpty())group="channel";
            if(!RANK.equals(group)&&!GROUPS.contains(group))group="other";
            if(menu.containsKey(id)){
                Section first=menu.get(id);
                if(!name.equals(first.name)||!group.equals(first.group))duplicate.add(id);
                continue;
            }
            menu.put(id,new Section(id,name,group,fields(directory,filters==null?null:filters.optJSONArray(id))));
        }
        for(String id:duplicate)menu.remove(id);
        byId=Collections.unmodifiableMap(menu);
        List<Section> ranked=new ArrayList<>(),other=new ArrayList<>();
        Set<String> present=new LinkedHashSet<>();
        for(Section section:menu.values()){
            if(section.ranked())ranked.add(section);
            else {other.add(section);present.add(section.group);}
        }
        ranks=Collections.unmodifiableList(ranked);
        categories=Collections.unmodifiableList(other);
        Section unfiltered=null;
        for(Section section:other){
            if(!section.fields.isEmpty())continue;
            if(!"channel".equals(section.group)&&!"genre".equals(section.group))continue;
            if(!"全部".equals(section.name))continue;
            if(unfiltered==null||section.id.equals(homeTid))unfiltered=section;
        }
        all=unfiltered;
        List<String> ordered=new ArrayList<>();
        for(String group:GROUPS)if(present.contains(group))ordered.add(group);
        if(present.contains("other"))ordered.add("other");
        groups=Collections.unmodifiableList(ordered);
    }
    void check(Directory account)throws Station.Denied{
        if(owner!=account||!account.online(source))throw new Station.Denied();
    }
    boolean browsable(Directory.Page directory){
        return !categories.isEmpty()||supportsRecommend&&directory!=null&&!directory.rows.isEmpty();
    }
    List<Section> group(String key){
        if(RANK.equals(key))return ranks;
        List<Section> subset=new ArrayList<>();
        for(Section section:categories)if(section.group.equals(key))subset.add(section);
        return subset;
    }
    private static String text(JSONObject item,String key){
        Object raw=item.opt(key);
        return raw instanceof String||raw instanceof Number?raw.toString().trim():"";
    }
    private static List<Field> fields(Directory directory,JSONArray raw){
        List<Field> out=new ArrayList<>();
        if(raw==null)return out;
        Set<String> keys=new HashSet<>();
        for(int i=0;i<raw.length();i++){
            JSONObject group=raw.optJSONObject(i);
            if(!directory.allowed(group))continue;
            String key=text(group,"key"),name=text(group,"name");
            JSONArray options=group.optJSONArray("value");
            if(key.isEmpty()||name.isEmpty()||options==null||!keys.add(key))continue;
            Map<String,String> values=new LinkedHashMap<>();
            values.put("","全部");
            for(int j=0;j<options.length();j++){
                JSONObject row=options.optJSONObject(j);
                if(!directory.allowed(row)||row.isNull("v"))continue;
                String label=text(row,"n"),v=text(row,"v");
                if(!label.isEmpty()&&!v.isEmpty()&&!values.containsKey(v))values.put(v,label);
            }
            if(values.size()>1)out.add(new Field(key,name,values));
        }
        return out;
    }

    // A shortcut is a single class ID or a single, declared value within that class.
    static final class Shortcut {
        final Section section;
        final String title;
        final Map<String,String> extend;
        Shortcut(Section section,String title,Map<String,String> extend){
            this.section=section;this.title=title;this.extend=extend;
        }
    }
    Field featuredField(){
        if(groups.contains("genre"))return null;
        for(Section section:categories)
            for(Field field:section.fields)if("topic".equals(field.key))return field;
        for(Section section:categories)if(!section.fields.isEmpty())return section.fields.get(0);
        return null;
    }
    Section firstCategory(){
        // A provider's explicit all-items class takes precedence over its featured channel.
        // An absent class means the original /home page, never the first genre or /recommend.
        if(all!=null)return all;
        Section home=byId.get(homeTid);
        if(home!=null&&"channel".equals(home.group))return home;
        Field featured=featuredField();
        if(featured!=null)for(Section section:categories)if(section.fields.contains(featured))return section;
        return null;
    }
    String startLabel(){return all==null?"首页片单":"全部";}
    String scope(Section section,Map<String,String> filters){
        if(section==null)return "首页片单";
        if(section==all)return "huolong".equals(source)&&"verified".equals(section.id)?"免费漫剧":"全部剧目";
        return groupName(section.group)+"  ·  "+section.selection(filters);
    }
    static final class CategoryTab {
        final String name;
        final Section direct;
        final List<Section> options;
        CategoryTab(String name,Section direct,List<Section> options){
            this.name=name;this.direct=direct;this.options=options;
        }
        boolean contains(Section section){
            return direct!=null?direct==section:section!=null&&options.contains(section);
        }
        // An actual channel list already contains its home entry. Other groups can reset
        // to the source's starting scope without manufacturing a category ID.
        private int offset(Section start){return contains(start)?0:1;}
        List<String> labels(OnlineCatalog menu){
            List<String> labels=new ArrayList<>();
            if(offset(menu.firstCategory())>0)labels.add(menu.startLabel());
            for(Section s:options)labels.add(s.name);
            return labels;
        }
        int index(OnlineCatalog menu,Section selected){
            int n=options.indexOf(selected);
            return n<0?0:n+offset(menu.firstCategory());
        }
        Section choice(OnlineCatalog menu,int index){
            int n=index-offset(menu.firstCategory());
            return n<0?menu.firstCategory():options.get(n);
        }
    }
    List<CategoryTab> tabs(){
        List<CategoryTab> tabs=new ArrayList<>();
        for(String group:groups)if(!"channel".equals(group)){
            List<Section> options=group(group);
            options.remove(all);
            tabs.add(new CategoryTab(groupName(group),null,options));
        }
        // Keep multi-field channels directly accessible. Put simple channel lists on
        // their own row, separate from the source's genres, settings and themes.
        List<Section> channels=group("channel");
        if(!tabs.isEmpty())channels.remove(all);
        boolean grouped=!tabs.isEmpty()&&channels.size()>1;
        for(Section item:channels)if(!item.fields.isEmpty())grouped=false;
        if(grouped)tabs.add(new CategoryTab(groupName("channel"),null,channels));
        else for(Section item:channels)tabs.add(new CategoryTab(item.name,item,Collections.emptyList()));
        return tabs;
    }
    String shortcutTitle(){
        Field field=featuredField();
        if(field!=null)return "全部"+field.label();
        return groups.isEmpty()?"首页片单":"全部"+groupName(groups.contains("genre")?"genre":groups.get(0));
    }
    List<Shortcut> shortcuts(){
        List<Shortcut> list=new ArrayList<>();
        Field group=featuredField();
        if(group!=null){
            for(Section section:categories)if(section.fields.contains(group)){
                for(Map.Entry<String,String> value:group.values.entrySet())if(!value.getKey().isEmpty())
                    list.add(new Shortcut(section,value.getValue(),Collections.singletonMap(group.key,value.getKey())));
                return list;
            }
        }
        if(groups.isEmpty())return list;
        for(Section section:group(groups.contains("genre")?"genre":groups.get(0)))
            if(section!=all)list.add(new Shortcut(section,section.name,Collections.emptyMap()));
        return list;
    }
}
