package cn.aikanduanju.tv;

import android.content.res.AssetManager;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.*;

// 片库、收藏和接着看都传入当前成员可见的剧目，保留原有顺序、分季和播放对象。
final class LocalTitleSearch {
    static final String ASSET="pinyin-initials.txt";
    private static final int FIRST=0x3400,END=0xa000;
    private static LocalTitleSearch shared;
    private final String letters;
    private LocalTitleSearch(String letters){this.letters=letters;}

    // 由 ICU 按单字预生成，一份表覆盖所有支持的电视系统，无成员或剧名缓存。
    static synchronized LocalTitleSearch load(AssetManager assets){
        if(shared==null){
            try(InputStream in=assets.open(ASSET)){
                shared=read(in);
            }catch(IOException missing){
                shared=new LocalTitleSearch("");
            }
        }
        return shared;
    }
    static LocalTitleSearch read(InputStream in)throws IOException{
        BufferedReader reader=new BufferedReader(new InputStreamReader(in,StandardCharsets.UTF_8));
        String line;
        while((line=reader.readLine())!=null&&!"[3400-9FFF]".equals(line)){}
        StringBuilder data=new StringBuilder(END-FIRST);
        while((line=reader.readLine())!=null){
            if(line.length()!=128)throw new IOException("首字母表行长异常");
            data.append(line);
        }
        if(data.length()!=END-FIRST||!data.toString().matches("[a-z.]+"))throw new IOException("首字母表不完整");
        return new LocalTitleSearch(data.toString());
    }
    boolean hasInitials(){return !letters.isEmpty();}
    private static String normalized(String text){
        return Normalizer.normalize(text,Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
    }
    private boolean matches(String title,String q,boolean initials){
        String text=normalized(title);
        if(text.contains(q))return true;
        if(!initials)return false;
        StringBuilder code=new StringBuilder(text.length());
        for(int i=0;i<text.length();){
            int c=text.codePointAt(i);
            i+=Character.charCount(c);
            if(c>='a'&&c<='z'||c>='0'&&c<='9')code.append((char)c);
            else if(c>=FIRST&&c<END)code.append(letters.charAt(c-FIRST));
            else if(!Character.isWhitespace(c)&&"·.,、:!-_《》()【】".indexOf(c)<0)
                code.append('.'); // 未收录的字保留边界，防止把前后两个字误拼成连续首字母。
        }
        return code.indexOf(q)>=0;
    }
    boolean contains(List<Library.Show> visible,String term){
        return !find(visible,term,true).isEmpty();
    }
    List<Library.Show> find(List<Library.Show> visible,String term){
        return find(visible,term,false);
    }
    private List<Library.Show> find(List<Library.Show> visible,String term,boolean first){
        String q=normalized(term).trim();
        List<Library.Show> rows=new ArrayList<>();
        if(q.isEmpty())return rows;
        boolean initials=hasInitials()&&q.matches("[a-z0-9]+")&&!q.matches("[0-9]+");
        for(Library.Show show:visible){
            boolean hit=matches(show.title,q,initials);
            if(!hit)for(Library.Season season:show.seasons){
                if(matches(season.title,q,initials)){hit=true;break;}
            }
            if(hit){rows.add(show);if(first)break;}
        }
        return rows;
    }
}
