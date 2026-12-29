package cn.aikanduanju.tv;

import android.content.*;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.concurrent.Executor;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import org.json.*;

// The chooser remembers a site and opaque profile ID. Neither the PIN nor a TV token is persisted.
final class Vault {
    private static final String ALIAS="aikan.tv.site.1";
    private final SharedPreferences prefs;
    private JSONObject choices;
    private long choicesRevision;
    private long hiddenRevision;
    Vault(Context context){prefs=context.getSharedPreferences(ALIAS,Context.MODE_PRIVATE);}

    private SecretKey key() throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if(store.containsAlias(ALIAS))return (SecretKey)store.getKey(ALIAS,null);
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setKeySize(256).build());
        return generator.generateKey();
    }

    synchronized void clear(){
        choices=null;choicesRevision++;hiddenRevision++;
        prefs.edit().clear().apply();
    }
    // Load once on the profile worker. Subsequent changes are confined to the
    // UI thread and only immutable snapshots are handed back to the workers.
    synchronized JSONObject choices(){
        if(choices==null)choices=read("choices");
        return choices;
    }
    synchronized void saveChoices(Executor io,JSONObject book){
        if(book!=choices)return;
        long revision=++choicesRevision;
        String snapshot=book.toString();
        io.execute(()->{
            synchronized(Vault.this){
                if(revision!=choicesRevision)return;
                try{write("choices",new JSONObject(snapshot));}
                catch(JSONException invalid){throw new IllegalStateException(invalid);}
            }
        });
    }
    synchronized HiddenHistory hidden(String site,Directory rights,String accountId){
        String member=HiddenHistory.member(site,rights.actor,accountId);
        if(!member.isEmpty())try{
            key();
            long epoch=hiddenRevision;
            JSONObject data=read("hidden");
            if(!prefs.contains("hidden")||data.has("members")){
                JSONObject members=data.optJSONObject("members");
                return new HiddenHistory(member,members==null?null:members.optJSONObject(member),
                    (k,at)->updateHidden(epoch,member,k,at));
            }
        }catch(Exception unavailable){ /* The encrypted store must be usable before offering removal. */ }
        return new HiddenHistory("",null,null);
    }
    private synchronized boolean updateHidden(long epoch,String member,String name,long at){
        if(epoch!=hiddenRevision)return false;
        try{
            JSONObject data=read("hidden");
            JSONObject members=data.optJSONObject("members");
            if(members==null&&prefs.contains("hidden"))return false;
            if(members==null)members=new JSONObject();
            JSONObject entries=members.optJSONObject(member);
            if(entries==null)entries=new JSONObject();
            if(at==0)entries.remove(name);else entries.put(name,at);
            if(entries.length()==0)members.remove(member);else members.put(member,entries);
            return write("hidden",data.put("members",members));
        }catch(JSONException invalid){return false;}
    }
    private JSONObject read(String field){
        String iv=prefs.getString(field.equals("station")?"iv":field+".iv",null);
        if(iv==null)return new JSONObject();
        try{
            Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(iv,Base64.NO_WRAP)));
            byte[] bytes=c.doFinal(Base64.decode(prefs.getString(field,""),Base64.NO_WRAP));
            return new JSONObject(new String(bytes,StandardCharsets.UTF_8));
        }catch(Exception invalid){return new JSONObject();}
    }
    private boolean write(String field,JSONObject data){
        try{
            Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE,key());
            String payload=Base64.encodeToString(c.doFinal(data.toString().getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
            SharedPreferences.Editor change=prefs.edit().putString(field.equals("station")?"iv":field+".iv",Base64.encodeToString(c.getIV(),Base64.NO_WRAP))
                .putString(field,payload);
            if("hidden".equals(field))return change.commit();
            change.apply();
            return true;
        }catch(Exception unavailable){if(!"hidden".equals(field))prefs.edit().remove(field).apply();return false;}
    }

    static final class Saved {
        final Station station;
        final String last;
        final boolean chooser;
        Saved(JSONObject data)throws JSONException{
            chooser=data.optBoolean("chooser");
            station=new Station(data.getString("origin"),chooser?"":data.optString("site"),chooser?"":data.optString("user"));
            last=data.optString("last");
        }
    }
    Saved load(){
        try{return new Saved(read("station"));}catch(Exception invalid){return null;}
    }
    boolean save(Station station,String last,boolean useChooser) {
        try{
            JSONObject data=new JSONObject().put("origin",station.address()).put("last",last)
                .put("chooser",useChooser || station.television);
            if(!useChooser && !station.television)data.put("site",station.site).put("user",station.user);
            return write("station",data);
        }catch(JSONException unavailable){return false;}
    }
    synchronized JSONArray history(Station station) {
        JSONObject data=read("guest");
        JSONArray items=station.address().equals(data.optString("origin"))?data.optJSONArray("items"):null;
        return items!=null?items:new JSONArray();
    }
    synchronized void watch(Station station,JSONObject record)throws JSONException{
        JSONArray recent=history(station), rows=new JSONArray().put(record);
        for(int i=0; i<recent.length() && rows.length()<100; i++){
            JSONObject old=recent.optJSONObject(i);
            if(old==null || old.getString("source").equals(record.getString("source")) &&
                old.getString("id").equals(record.getString("id")))continue;
            rows.put(old);
        }
        write("guest",new JSONObject().put("origin",station.address()).put("items",rows));
    }
}
