import test from 'node:test';
import assert from 'node:assert/strict';
import {mediaStatus} from '../src/review.mjs';
for(const [label,input,expected] of [
 ['empty',null,'missing'],['stream',{videoWidth:0,_isLive:true},'live'],
 ['broken',{naturalWidth:0,complete:true,width:10,height:10},'error'],
 ['pending',{naturalWidth:0,complete:false},'loading'],
 ['canvas',{width:3,height:4},'ready'],
 ['video',{videoWidth:128,videoHeight:64,readyState:2},'ready'],
 ['poster only',{videoWidth:128,videoHeight:64,readyState:1},'loading'],
 ['decode error',{videoWidth:0,error:{}},'error'],
 ['bitmap',{naturalWidth:8,naturalHeight:4},'ready']
]) test(label,()=>assert.equal(mediaStatus(input),expected));
