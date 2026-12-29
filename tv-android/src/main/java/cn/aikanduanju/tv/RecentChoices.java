package cn.aikanduanju.tv;

import java.util.*;
import org.json.*;

// UI-thread state. The outer object, including its member keys, stays inside Vault.
final class RecentChoices {
    private static final int TERMS=6, TAGS=4;
    private final JSONObject book;
    private final String member;
    private final Directory access;
    private final Runnable changed;

    RecentChoices(JSONObject book,String site,Directory account,String accountId,Runnable save){
        this.book=book;access=account;changed=save;
        // A shared viewing account still has its own TV identity. Never key by nickname.
        member=site.isEmpty()||account.actor==0||account.adult||account.localAdult||
            account.actor<0&&accountId.isEmpty()?"":new JSONArray().put(site).put(account.actor)
                .put(account.actor<0?accountId:"").toString();
    }

    private boolean canSearch(String source){
        return !member.isEmpty()&&SearchSession.allowed(access,source);
    }
    private List<String> list(String key,int limit){
        JSONObject choices=book.optJSONObject(member);
        JSONArray items=choices==null?null:choices.optJSONArray(key);
        List<String> result=new ArrayList<>();
        if(items!=null)for(int i=0;i<items.length()&&result.size()<limit;i++){
            Object value=items.opt(i);
            if(value instanceof String&&valid((String)value))result.add((String)value);
        }
        return result;
    }
    private void replace(String key,List<String> items){
        try{
            JSONObject choices=book.optJSONObject(member);
            if(choices==null)choices=new JSONObject();
            if(items.isEmpty())choices.remove(key);
            else choices.put(key,new JSONArray(items));
            if(choices.length()==0)book.remove(member);
            else book.put(member,choices);
            changed.run();
        }catch(JSONException invalid){throw new IllegalStateException(invalid);}
    }
    private static boolean valid(String item){
        if(item.trim().isEmpty()||item.length()>80)return false;
        for(int i=0;i<item.length();i++)if(Character.isISOControl(item.charAt(i)))return false;
        return true;
    }
    private void remember(String key,String text,int limit){
        String item=text.trim();
        if(!valid(item))return;
        List<String> items=list(key,limit);
        if(!items.isEmpty()&&items.get(0).equals(item))return;
        for(Iterator<String> it=items.iterator();it.hasNext();)if(it.next().equalsIgnoreCase(item))it.remove();
        items.add(0,item);
        if(items.size()>limit)items.remove(limit);
        replace(key,items);
    }

    List<String> searches(String source){
        return canSearch(source)?list("search/"+source,TERMS):Collections.emptyList();
    }
    void searched(String source,String term){
        if(canSearch(source))remember("search/"+source,term,TERMS);
    }
    void clearSearches(String source){
        if(canSearch(source))replace("search/"+source,Collections.emptyList());
    }
    void tag(String name){
        if(!member.isEmpty()&&access.local)remember("tags",name,TAGS);
    }

    // Promote exact matches only. Keep every other tag in catalogue order.
    List<String> orderedTags(List<String> available){
        List<String> result=new ArrayList<>();
        if(!member.isEmpty()&&access.local)for(String tag:list("tags",TAGS))
            if(available.contains(tag))result.add(tag);
        List<String> rest=new ArrayList<>(available);
        rest.removeAll(result);result.addAll(rest);
        return result;
    }
}
