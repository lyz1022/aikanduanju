package cn.aikanduanju.tv;

import java.util.*;

// One submitted word, independent result windows. Only an explicitly chosen
// provider can generate a request. Local scope IDs cannot be platform IDs.
final class SearchSession {
    static final String LOCAL="", FAVORITES="#favorites", HISTORY="#history", CHOOSE="#choose";
    private final Directory access;
    private final Map<String,Page> pages=new HashMap<>();
    private final List<String> platforms=new ArrayList<>();
    private String scope,platform,term="";
    private Request pending;

    static boolean provider(Directory access,String id){
        return !"__all".equals(id)&&access.online(id);
    }
    static boolean allowed(Directory access,String id){
        if(LOCAL.equals(id))return access.local;
        if(FAVORITES.equals(id))return access.favorites&&hasPlatform(access);
        if(HISTORY.equals(id))return access.local||hasPlatform(access);
        return provider(access,id);
    }
    private static boolean hasPlatform(Directory access){
        for(String id:access.sources.keySet())if(provider(access,id))return true;
        return false;
    }
    SearchSession(Directory access,String current,boolean global){
        this.access=access;
        for(String id:access.sources.keySet())if(provider(access,id))platforms.add(id);
        platform=platforms.contains(current)?current:CHOOSE;
        List<String> order=tabs();
        scope=global&&!order.isEmpty()?order.get(0):platform;
    }
    List<String> tabs(){
        List<String> order=new ArrayList<>();
        if(access.local)order.add(LOCAL);
        if(allowed(access,FAVORITES))order.add(FAVORITES);
        if(!platforms.isEmpty())order.add(platform);
        if(allowed(access,HISTORY))order.add(HISTORY);
        return order;
    }
    List<String> choices(){
        List<String> order=tabs();
        int at=order.indexOf(platform);
        if(at>=0){order.remove(at);order.addAll(at,platforms);}
        return order;
    }
    List<String> platforms(){return Collections.unmodifiableList(platforms);}
    String scope(){return scope;}
    boolean online(){return provider(access,scope);}
    String term(){return term;}
    Page page(){
        Page page=pages.get(scope);
        if(page==null){page=new Page();pages.put(scope,page);}
        return page;
    }
    boolean select(String id){
        if(!allowed(access,id))return false;
        cancel();scope=id;
        if(online())platform=id;
        return true;
    }
    void submit(String text){
        cancel();
        String word=text.trim();
        if(!term.equals(word)){term=word;pages.clear();}
        else pages.remove(scope);
    }
    void cancel(){pending=null;}
    boolean busy(){return pending!=null;}
    boolean current(Request task){return task!=null&&task==pending;}
    Request begin(int number,boolean last,boolean crossing){
        if(!online()||term.isEmpty()||busy()||number<1||number>500)return null;
        Page page=page();
        page.failed=null;
        if(!page.rows.isEmpty())page.places.remember(page.number,page.index,page.rows.get(page.index));
        return pending=new Request(scope,term,number,page.extra(number),last,crossing);
    }
    boolean fail(Request task){
        if(!current(task))return false;
        page().failed=task;cancel();return true;
    }
    boolean accept(Request task,Directory.Page found){
        if(!current(task))return false;
        Page page=page();
        OnlineLists.Bookmark mark=page.places.destination(task.number,task.crossing);
        page.rows=found.rows;page.number=task.number;
        page.more=found.hasMore&&task.number<500;
        page.extraByPage.put(task.number+1,found.continueExtra);
        page.index=mark!=null?mark.resolve(found.rows):task.last?Math.max(0,found.rows.size()-1):0;
        page.emptyDirection=found.rows.isEmpty()?OnlineLists.emptySearchDirection(page.number,page.more,task.last):0;
        page.loaded=true;
        cancel();return true;
    }
    static final class Request {
        final String source,term;
        final int number;
        final boolean extra,last,crossing;
        private Request(String source,String term,int number,boolean extra,boolean last,boolean crossing){
            this.source=source;this.term=term;this.number=number;
            this.extra=extra;this.last=last;this.crossing=crossing;
        }
    }
    static final class Page {
        private final Map<Integer,Remote.PageMemory> screens=new HashMap<>();
        private final Map<Integer,Boolean> extraByPage=new HashMap<>();
        private final OnlineLists.PageFocus places=new OnlineLists.PageFocus();
        List<Library.Show> rows=Collections.emptyList();
        int index,number=1,emptyDirection;
        boolean loaded,more;
        Request failed;
        private boolean extra(int page){return page>1&&Boolean.TRUE.equals(extraByPage.get(page));}
        void replace(List<Library.Show> items){
            OnlineLists.Bookmark anchor=new OnlineLists.Bookmark();
            if(!rows.isEmpty())anchor.remember(number,index,rows.get(index));
            rows=items;
            index=anchor.resolve(rows);
            loaded=true;
        }
        int screen(int direction,int size){
            Remote.PageMemory memory=screens.get(number);
            if(memory==null){memory=new Remote.PageMemory();screens.put(number,memory);}
            return memory.move(index,direction,rows.size(),size);
        }
    }
}
