package cn.aikanduanju.tv;

import org.junit.Test;
import static org.junit.Assert.*;

public class SeekFramesTest {
    @Test public void directFileIsBoundToTheOriginalEpisode(){
        for(String file:new String[]{"/api/downloads/clip/episodes/6","/api/downloads/clip/file",
                "/api/offline/external/0123456789abcdef0123456789abcdef","/api/tv/asset/a.mp4"}){
            assertTrue(SeekFrames.allowed(file,false,file));
            assertFalse(SeekFrames.allowed(file,false,"/api/downloads/clip/episodes/7"));
            assertFalse(SeekFrames.allowed(file,false,"/api/tv/asset/b.mp4"));
            assertFalse(SeekFrames.allowed(file,false,"/api/me/history"));
        }
        assertFalse(SeekFrames.allowed("/api/downloads/clip/timeline",false,"/api/downloads/clip/timeline"));
    }
    @Test public void segmentAccessIsScopedToTheActivePlaylist(){
        String dir="/api/downloads/clip/episodes/6/hls/720/";
        String manifest=dir+"index.m3u8";
        assertTrue(SeekFrames.allowed(manifest,true,manifest));
        assertTrue(SeekFrames.allowed(manifest,true,dir+"123.ts"));
        assertFalse(SeekFrames.allowed(manifest,true,dir+"../../123.ts"));
        assertFalse(SeekFrames.allowed(manifest,true,dir.replace("/6/","/7/")+"123.ts"));
        assertFalse(SeekFrames.allowed(manifest,true,dir.replace("720","360")+"123.ts"));
        assertFalse(SeekFrames.allowed(manifest,true,"/api/tv/asset/child.ts"));
        String playlist="/api/tv/asset/abc.m3u8";
        assertTrue(SeekFrames.allowed(playlist,true,"/api/tv/asset/child.ts"));
        assertFalse(SeekFrames.allowed(playlist,true,dir+"123.ts"));
        assertFalse(SeekFrames.allowed(playlist,true,"/api/tv/asset/../history"));
    }
}
